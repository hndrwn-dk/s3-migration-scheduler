# Windows app built with Tauri (preview)

A lightweight alternative to the Electron app. It shows the same pages in the WebView2 browser that Windows 11 already has, so the installer does not carry a browser of its own. Node.js and the MinIO client are included; nothing else has to be installed.

The Electron app stays the main desktop app until this one works on Windows, macOS and Linux.

## Using it next to the Electron app

- It installs as "S3 Migration Scheduler Preview", without administrator rights, and does not replace the Electron app.
- Both use the same history in `%APPDATA%\S3 Migration Scheduler\S3MigrationScheduler` and the same S3 connections. Only one of them can run at a time.
- The history of an Electron app older than 1.3.0 is still in its program folder. Update that app to 1.3.0 or later first; its installer moves the history.
- Closing the app stops the server and any running migration. The app asks first when a migration is running. Scheduled migrations only run while the app is open.

If the app does not start, the reason is in `server.log` in the folder above. Set `S3_SCHEDULER_DATA_DIR` to use another folder.

## Building

You need 64-bit Windows, Node.js 22.12 or later, [Rust](https://rustup.rs) and the Visual Studio Build Tools with the "Desktop development with C++" workload.

```powershell
cd tauri-app
npm install
npm run build:win
```

The installer is written to `src-tauri\target\release\bundle\nsis\`. It is not signed, so Windows may show a warning when you start it.

`scripts/prepare.mjs` runs first. It builds the client, installs the server modules, and downloads Node.js and checks its checksum. The result is in `stage/`, which is exactly what the installer contains besides the app itself.
