# Baud

Baud is a simple chat app, inspired by my personal amalgamation of classic computer aesthetics. It is built using Rust, Axum, and Tokio, is pretty fast and fun to use, and is tuned for keyboard-only use. Run it using `cargo run`.

## Creating channels

To create channels, start the server with `BAUD_ADMIN_PASSWORD="your-secret" cargo run` and enter that password under **+ CREATE CHANNEL**.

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
