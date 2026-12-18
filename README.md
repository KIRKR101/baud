# Baud

Baud is a simple chat app, inspired by my personal amalgamation of classic computer aesthetics. It is built using Rust, Axum, and Tokio, is pretty fast and fun to use, and is tuned for keyboard-only use. Run it using `cargo run`.

## Creating channels

Set `BAUD_ADMIN_PASSWORD` when starting the server, for example `BAUD_ADMIN_PASSWORD="your-secret" cargo run`. Use **+ CREATE CHANNEL** and enter that password. Channel names use lowercase letters, numbers, and hyphens (up to 32 characters). Channels persist across restarts and appear for connected users. If the variable is unset, channel creation is disabled. Keep the password private and use HTTPS when accessing the server over a network.

## Keyboard shortcuts

Use Option in place of Alt on a Mac.

| Shortcut | Action |
| --- | --- |
| Alt+M | Browse messages |
| Alt+U | Open users |
| Alt+1–3 | Switch channels |
| F1 | Edit profile |
| F2 | Switch to the next channel |
| / | Focus the message composer |
| Escape | Close or return to the composer; cancel a reply |
| ↑ / ↓ | Move between messages or channels when focused |
| Home / End | Move to the first or last loaded message |
| R | Reply to the focused message |
| P | Open the focused message's sender profile |
| Enter | Follow the focused message's quoted reply |
