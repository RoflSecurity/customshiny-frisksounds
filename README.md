# Custom Shiny & Frisk Sounds

[![Live Version](https://img.shields.io/badge/ON_PRODUCTION-brightgreen?style=for-the-badge)](https://ez.truc-bidule.fr/)

[🌐 LIVE VERSION ON PRODUCTION](https://ez.truc-bidule.fr/)

Custom Shiny & Frisk Sounds is an open-source PokeMMO mod generator. It provides a web interface for creating `.mod` files with customized sounds for Shiny particles, Frisk and abilities.

<img width="529" height="900" alt="image" src="https://github.com/user-attachments/assets/89268e1f-049e-485e-bffe-9f48681ab451" />


The frontend is built with React and Vite. The backend uses Node.js and Express to process the selected options, download custom audio from YouTube with `yt-dlp`, convert it with FFmpeg, and generate the resulting PokeMMO mod archive.

The interface lets users choose the default sound, silence, or a custom YouTube sound for Shiny particles and Frisk/abilities. It also provides options to keep or mute other game sounds and the shared Signal Beam sound.

The project is published to make its implementation and technical approach readable and reusable by other developers.

## Project structure

```text
customshiny-frisksounds/
├── mod-backend/
│   ├── assets/
│   │   ├── custom/
│   │   │   ├── base.mod
│   │   │   ├── base-empty.mod
│   │   │   ├── base-muted.mod
│   │   │   ├── builds/                 # Temporary build files
│   │   │   └── exports/                # Generated mods
│   │   └── vierge/
│   │       └── Shiny+FriskSoundsOnly/  # Source PokeMMO sounds
│   ├── private-downloads/
│   │   └── testing-sounds.mod
│   ├── build-base.js
│   ├── build-base-variants.js
│   ├── server.js
│   └── package.json
└── mod-frontend/
    ├── public/
    ├── src/
    ├── index.html
    ├── vite.config.js
    └── package.json
```

## Requirements

- Node.js `20.19+` or `22.12+` (Node.js 22.12+ recommended), with npm.
- `yt-dlp`
- FFmpeg and `ffprobe`
- `zip` and `unzip`

On Debian or Ubuntu, the system packages can be installed with:

```bash
sudo apt-get update
sudo apt-get install -y ffmpeg yt-dlp zip unzip
```

Check the installed tools:

```bash
node --version
npm --version
yt-dlp --version
ffmpeg -version
ffprobe -version
zip -v
unzip -v
```

## Installation

Clone the repository and install the dependencies for both applications:

```bash
git clone https://github.com/RoflSecurity/customshiny-frisksounds.git
cd customshiny-frisksounds
cd mod-backend && npm ci
cd ../mod-frontend && npm ci
cd ..
```

Create the backend environment file for local development:

```bash
cat > mod-backend/.env <<'EOF_ENV'
PORT=3000
CORS_ALLOWED_ORIGINS=http://127.0.0.1:5173
EOF_ENV
```

`PORT` defaults to `3000`. `CORS_ALLOWED_ORIGINS` must contain the exact frontend origin(s), separated by commas.

## Local development (without PM2)

From the repository root, start the backend in a first terminal:

```bash
cd mod-backend
npm start
```

From the repository root, start the frontend in a second terminal:

```bash
cd mod-frontend
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

Open `http://127.0.0.1:5173` in your browser.

**Local API note:** the frontend currently defines its API URL directly in `mod-frontend/src/App.jsx` and defaults to the deployed API. To send requests to the local backend, change the `API_BASE` value to:

```js
const API_BASE = "http://127.0.0.1:3000";
```

The backend `.env` above allows requests from `http://127.0.0.1:5173`.

## Local development (with PM2)

Install PM2 globally if it is not already installed:

```bash
npm install -g pm2
```

From the repository root, start both applications with PM2:

```bash
cd mod-backend
pm2 start server.js --name customshiny-backend
cd ../mod-frontend
pm2 start npm --name customshiny-frontend -- run dev -- --host 127.0.0.1 --port 5173 --strictPort
pm2 save
```

Useful PM2 commands:

```bash
pm2 status
pm2 logs customshiny-backend
pm2 logs customshiny-frontend
pm2 restart customshiny-backend
pm2 restart customshiny-frontend
pm2 stop customshiny-backend customshiny-frontend
pm2 delete customshiny-backend customshiny-frontend
```

## Rebuilding the base mods

The repository includes the generated base archives required by the backend. To rebuild them from the source sound tree, run these commands in order:

```bash
cd mod-backend
node build-base.js
node build-base-variants.js
```

The scripts create `assets/custom/base.mod`, `assets/custom/base-empty.mod`, and `assets/custom/base-muted.mod`. They require `zip` and `unzip`.

## Bug reports and support

If you find a bug or need help, please post in the [PokeMMO forum topic](https://forums.pokemmo.com/index.php?/topic/198101-custom-shiny-frisk-sounds-online-tool/). Please do not open GitHub Issues for bug reports.
