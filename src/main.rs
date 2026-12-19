use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::StatusCode,
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
    Row, SqlitePool,
};
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::{broadcast, Mutex};
use tower_http::services::ServeDir;

#[derive(Clone)]
struct AppState {
    tx: broadcast::Sender<Event>,
    db: SqlitePool,
    online: Arc<AtomicUsize>,
    users_online: Arc<Mutex<HashMap<String, usize>>>,
    admin_password: Option<String>,
}
#[derive(Clone, Serialize)]
struct Reply {
    id: i64,
    sender_id: String,
    name: String,
    text: String,
}
#[derive(Clone, Serialize)]
struct Event {
    kind: String,
    id: i64,
    reply: Option<Reply>,
    sender_id: String,
    channel: String,
    name: String,
    text: String,
    time: u64,
    online: usize,
}
#[derive(Deserialize)]
struct Incoming {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    sender_id: String,
    #[serde(default)]
    channel: String,
    name: String,
    #[serde(default)]
    bio: Option<String>,
    #[serde(default)]
    reply_to: Option<i64>,
    #[serde(default)]
    text: String,
}

#[tokio::main]
async fn main() {
    let (tx, _) = broadcast::channel(256);
    let db = init_db().await.expect("initialize SQLite database");
    let state = AppState {
        tx,
        db,
        online: Arc::new(AtomicUsize::new(0)),
        users_online: Arc::new(Mutex::new(HashMap::new())),
        admin_password: std::env::var("BAUD_ADMIN_PASSWORD")
            .ok()
            .filter(|s| !s.is_empty()),
    };
    let app = Router::new()
        .route("/ws", get(ws))
        .route("/messages", get(get_messages))
        .route("/channels", get(get_channels).post(create_channel))
        .route("/users", get(get_users))
        .fallback_service(ServeDir::new("static").append_index_html_on_directories(true))
        .with_state(state);
    let addr = SocketAddr::from(([0, 0, 0, 0], 3000));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("bind port 3000");
    println!("BAUD listening on http://localhost:3000");
    axum::serve(listener, app).await.expect("serve application");
}
async fn init_db() -> Result<SqlitePool, sqlx::Error> {
    let options = SqliteConnectOptions::new()
        .filename("baud.db")
        .create_if_missing(true);
    let db = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await?;
    let mut tx = db.begin().await?;
    sqlx::query("CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, channel TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, time INTEGER NOT NULL)").execute(&mut *tx).await?;
    // Upgrade databases created before profiles and replies.
    let columns = sqlx::query("PRAGMA table_info(messages)")
        .fetch_all(&mut *tx)
        .await?;
    if !columns
        .iter()
        .any(|row| row.get::<String, _>("name") == "sender_id")
    {
        sqlx::query("ALTER TABLE messages ADD COLUMN sender_id TEXT NOT NULL DEFAULT ''")
            .execute(&mut *tx)
            .await?;
    }
    if !columns
        .iter()
        .any(|row| row.get::<String, _>("name") == "reply_to")
    {
        sqlx::query("ALTER TABLE messages ADD COLUMN reply_to INTEGER REFERENCES messages(id)")
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS messages_channel_time_id ON messages(channel, time, id)",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query("CREATE INDEX IF NOT EXISTS messages_sender_id ON messages(sender_id)")
        .execute(&mut *tx)
        .await?;
    sqlx::query("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL)")
        .execute(&mut *tx)
        .await?;
    let user_columns = sqlx::query("PRAGMA table_info(users)")
        .fetch_all(&mut *tx)
        .await?;
    if !user_columns
        .iter()
        .any(|row| row.get::<String, _>("name") == "bio")
    {
        sqlx::query("ALTER TABLE users ADD COLUMN bio TEXT NOT NULL DEFAULT ''")
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("INSERT OR IGNORE INTO users (id, name) SELECT sender_id, name FROM messages WHERE sender_id != '' GROUP BY sender_id").execute(&mut *tx).await?;
    sqlx::query("CREATE TABLE IF NOT EXISTS channels (name TEXT PRIMARY KEY)")
        .execute(&mut *tx)
        .await?;
    for name in ["general", "after-hours", "help-desk"] {
        sqlx::query("INSERT OR IGNORE INTO channels (name) VALUES (?)")
            .bind(name)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(db)
}

async fn channel_exists(db: &SqlitePool, name: &str) -> Result<bool, StatusCode> {
    sqlx::query_scalar::<_, i64>("SELECT EXISTS(SELECT 1 FROM channels WHERE name = ?)")
        .bind(name)
        .fetch_one(db)
        .await
        .map(|n| n != 0)
        .map_err(|err| {
            eprintln!("Failed to check channel: {err}");
            StatusCode::INTERNAL_SERVER_ERROR
        })
}

async fn get_channels(State(state): State<AppState>) -> Result<Json<Vec<String>>, StatusCode> {
    let names = sqlx::query_scalar::<_, String>("SELECT name FROM channels ORDER BY rowid")
        .fetch_all(&state.db)
        .await
        .map_err(|err| {
            eprintln!("Failed to load channels: {err}");
            StatusCode::INTERNAL_SERVER_ERROR
        })?;
    Ok(Json(names))
}

#[derive(Deserialize)]
struct NewChannel {
    name: String,
    password: String,
}

async fn create_channel(
    State(state): State<AppState>,
    Json(input): Json<NewChannel>,
) -> Result<StatusCode, StatusCode> {
    let Some(password) = state.admin_password.as_deref() else {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    };
    if password != input.password {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let name = input.name.trim();
    if name.is_empty()
        || name.len() > 32
        || !name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        || name.starts_with('-')
        || name.ends_with('-')
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let result = sqlx::query("INSERT OR IGNORE INTO channels (name) VALUES (?)")
        .bind(name)
        .execute(&state.db)
        .await
        .map_err(|err| {
            eprintln!("Failed to create channel: {err}");
            StatusCode::INTERNAL_SERVER_ERROR
        })?;
    if result.rows_affected() == 0 {
        return Err(StatusCode::CONFLICT);
    }
    let _ = state.tx.send(Event {
        kind: "channel".into(),
        id: 0,
        reply: None,
        sender_id: String::new(),
        channel: name.into(),
        name: String::new(),
        text: String::new(),
        time: 0,
        online: 0,
    });
    Ok(StatusCode::CREATED)
}

#[derive(Deserialize)]
struct HistoryQuery {
    channel: String,
    before: Option<i64>,
}

async fn get_messages(
    State(state): State<AppState>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<Vec<Event>>, StatusCode> {
    if query.before.is_some_and(|id| id <= 0) {
        return Err(StatusCode::BAD_REQUEST);
    }
    if !channel_exists(&state.db, &query.channel).await? {
        return Err(StatusCode::BAD_REQUEST);
    }
    // The ID breaks ties between messages with the same timestamp.
    let rows = sqlx::query("SELECT m.id, m.sender_id, m.channel, m.name, m.text, m.time, p.id AS parent_id, p.sender_id AS parent_sender, p.name AS parent_name, p.text AS parent_text FROM messages m LEFT JOIN messages p ON p.id = m.reply_to AND p.channel = m.channel WHERE m.channel = ? AND (? IS NULL OR (m.time, m.id) < (SELECT time, id FROM messages WHERE channel = m.channel AND id = ?)) ORDER BY m.time DESC, m.id DESC LIMIT 50")
        .bind(&query.channel).bind(query.before).bind(query.before).fetch_all(&state.db).await
        .map_err(|err| { eprintln!("Failed to load messages: {err}"); StatusCode::INTERNAL_SERVER_ERROR })?;
    let mut events: Vec<Event> = rows
        .into_iter()
        .map(|row| Event {
            kind: "message".into(),
            id: row.get("id"),
            reply: row.get::<Option<i64>, _>("parent_id").map(|id| Reply {
                id,
                sender_id: row.get("parent_sender"),
                name: row.get("parent_name"),
                text: row.get("parent_text"),
            }),
            sender_id: row.get("sender_id"),
            channel: row.get("channel"),
            name: row.get("name"),
            text: row.get("text"),
            time: row.get::<i64, _>("time") as u64,
            online: 0,
        })
        .collect();
    events.reverse();
    Ok(Json(events))
}
#[derive(Serialize)]
struct UserProfile {
    id: String,
    name: String,
    online: bool,
    messages: i64,
    bio: String,
}

async fn get_users(State(state): State<AppState>) -> Result<Json<Vec<UserProfile>>, StatusCode> {
    let rows = sqlx::query("SELECT users.id, users.name, users.bio, COUNT(messages.id) AS message_count FROM users LEFT JOIN messages ON messages.sender_id = users.id GROUP BY users.id, users.name")
        .fetch_all(&state.db).await.map_err(|err| { eprintln!("Failed to load users: {err}"); StatusCode::INTERNAL_SERVER_ERROR })?;
    let online = state.users_online.lock().await;
    let mut users: Vec<UserProfile> = rows
        .into_iter()
        .map(|row| {
            let id: String = row.get("id");
            UserProfile {
                online: online.contains_key(&id),
                id,
                name: row.get("name"),
                messages: row.get("message_count"),
                bio: row.get("bio"),
            }
        })
        .collect();
    users.sort_by(|a, b| {
        b.online
            .cmp(&a.online)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(Json(users))
}
async fn ws(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| session(socket, state))
}
async fn session(socket: WebSocket, state: AppState) {
    let (mut sender, mut receiver) = socket.split();
    let count = state.online.fetch_add(1, Ordering::SeqCst) + 1;
    let mut rx = state.tx.subscribe();
    let mut registered_id: Option<String> = None;
    let presence = |online| Event {
        kind: "presence".into(),
        id: 0,
        reply: None,
        sender_id: String::new(),
        channel: String::new(),
        name: String::new(),
        text: String::new(),
        time: 0,
        online,
    };
    let _ = state.tx.send(presence(count));
    loop {
        tokio::select! {
            incoming = receiver.next() => match incoming {
                Some(Ok(Message::Text(raw))) => {
                    if let Ok(msg) = serde_json::from_str::<Incoming>(&raw) {
                        let name: String = msg.name.trim().chars().take(14).collect();
                        let sender_id = msg.sender_id;
                        if name.is_empty() || sender_id.len() != 36 || !sender_id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') { continue; }
                        if let Some(ref registered) = registered_id {
                            if registered != &sender_id { continue; }
                        } else if msg.kind != "nick" { continue; }
                        if msg.kind == "nick" {
                            let update = async {
                                let mut tx = state.db.begin().await?;
                                sqlx::query("INSERT INTO users (id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name").bind(&sender_id).bind(&name).execute(&mut *tx).await?;
                                sqlx::query("UPDATE messages SET name = ? WHERE sender_id = ?").bind(&name).bind(&sender_id).execute(&mut *tx).await?;
                                if let Some(bio) = &msg.bio { let bio: String = bio.trim().chars().take(280).collect(); sqlx::query("UPDATE users SET bio = ? WHERE id = ?").bind(bio).bind(&sender_id).execute(&mut *tx).await?; }
                                tx.commit().await
                            }.await;
                            match update {
                                Ok(()) => {
                                    if registered_id.is_none() {
                                        *state.users_online.lock().await.entry(sender_id.clone()).or_insert(0) += 1;
                                        registered_id = Some(sender_id.clone());
                                    }
                                    let _ = state.tx.send(Event { kind: "nick".into(), id: 0, reply: None, sender_id, channel: String::new(), name, text: String::new(), time: 0, online: 0 });
                                }
                                Err(err) => { eprintln!("Failed to update handle: {err}"); break; }
                            }
                            continue;
                        }
                        let text: String = msg.text.trim().chars().take(500).collect();
                        if text.is_empty() { continue; }
                        match channel_exists(&state.db, &msg.channel).await { Ok(true) => {}, Ok(false) => continue, Err(_) => break }
                        let reply = if let Some(id) = msg.reply_to {
                            match sqlx::query("SELECT id, sender_id, name, text FROM messages WHERE id = ? AND channel = ?").bind(id).bind(&msg.channel).fetch_optional(&state.db).await {
                                Ok(Some(row)) => Some(Reply { id: row.get("id"), sender_id: row.get("sender_id"), name: row.get("name"), text: row.get("text") }),
                                Ok(None) => continue,
                                Err(err) => { eprintln!("Failed to load reply: {err}"); break; }
                            }
                        } else { None };
                        let mut event = Event { kind: "message".into(), id: 0, reply, sender_id, channel: msg.channel, name, text, time: SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs(), online: state.online.load(Ordering::SeqCst) };
                        match sqlx::query("INSERT INTO messages (channel, name, text, time, sender_id, reply_to) VALUES (?, ?, ?, ?, ?, ?)")
                            .bind(&event.channel).bind(&event.name).bind(&event.text).bind(event.time as i64).bind(&event.sender_id).bind(event.reply.as_ref().map(|reply| reply.id))
                            .execute(&state.db).await {
                            Ok(result) => { event.id = result.last_insert_rowid(); let _ = state.tx.send(event); }
                            Err(err) => { eprintln!("Failed to save message: {err}"); break; }
                        }
                    }
                },
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            },
            event = rx.recv() => match event {
                Ok(event) => if sender.send(Message::Text(serde_json::to_string(&event).unwrap().into())).await.is_err() { break; },
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            }
        }
    }
    // A user stays online until their last connection closes.
    if let Some(id) = registered_id {
        let mut online = state.users_online.lock().await;
        if let Some(count) = online.get_mut(&id) {
            *count -= 1;
            if *count == 0 {
                online.remove(&id);
            }
        }
    }
    let count = state.online.fetch_sub(1, Ordering::SeqCst) - 1;
    let _ = state.tx.send(presence(count));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_admin_can_create_valid_unique_channels() {
        let db = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query("CREATE TABLE channels (name TEXT PRIMARY KEY)")
            .execute(&db)
            .await
            .unwrap();
        let (tx, mut rx) = broadcast::channel(8);
        let mut state = AppState {
            tx,
            db,
            online: Arc::new(AtomicUsize::new(0)),
            users_online: Arc::new(Mutex::new(HashMap::new())),
            admin_password: Some("secret".into()),
        };
        let request = |name: &str, password: &str| {
            Json(NewChannel {
                name: name.into(),
                password: password.into(),
            })
        };
        assert_eq!(
            create_channel(State(state.clone()), request("news", "wrong")).await,
            Err(StatusCode::UNAUTHORIZED)
        );
        assert_eq!(
            create_channel(State(state.clone()), request("Bad name", "secret")).await,
            Err(StatusCode::BAD_REQUEST)
        );
        assert_eq!(
            create_channel(State(state.clone()), request("news", "secret")).await,
            Ok(StatusCode::CREATED)
        );
        assert_eq!(rx.try_recv().unwrap().channel, "news");
        assert!(channel_exists(&state.db, "news").await.unwrap());
        assert_eq!(
            create_channel(State(state.clone()), request("news", "secret")).await,
            Err(StatusCode::CONFLICT)
        );
        state.admin_password = None;
        assert_eq!(
            create_channel(State(state), request("other", "")).await,
            Err(StatusCode::SERVICE_UNAVAILABLE)
        );
    }

    #[tokio::test]
    async fn history_paginates_by_timestamp_then_id() {
        let db = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query("CREATE TABLE messages (id INTEGER PRIMARY KEY, sender_id TEXT NOT NULL, channel TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, time INTEGER NOT NULL, reply_to INTEGER)")
            .execute(&db).await.unwrap();
        sqlx::query("CREATE TABLE channels (name TEXT PRIMARY KEY)")
            .execute(&db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO channels VALUES ('general')")
            .execute(&db)
            .await
            .unwrap();
        for id in 1..=130 {
            let time = if id <= 70 { 200 } else { 100 };
            sqlx::query("INSERT INTO messages VALUES (?, '', 'general', 'name', 'text', ?, NULL)")
                .bind(id)
                .bind(time)
                .execute(&db)
                .await
                .unwrap();
        }
        let (tx, _) = broadcast::channel(1);
        let state = AppState {
            tx,
            db,
            online: Arc::new(AtomicUsize::new(0)),
            users_online: Arc::new(Mutex::new(HashMap::new())),
            admin_password: None,
        };
        let mut before = None;
        let mut pages = Vec::new();
        loop {
            let Json(page) = get_messages(
                State(state.clone()),
                Query(HistoryQuery {
                    channel: "general".into(),
                    before,
                }),
            )
            .await
            .unwrap();
            if page.is_empty() {
                break;
            }
            before = Some(page[0].id);
            pages.push(page);
        }
        let events: Vec<_> = pages.into_iter().rev().flatten().collect();
        assert_eq!(events.len(), 130);
        assert!(events
            .windows(2)
            .all(|pair| (pair[0].time, pair[0].id) < (pair[1].time, pair[1].id)));
        assert_eq!(events.first().unwrap().id, 71);
        assert_eq!(events.last().unwrap().id, 70);
    }
}
