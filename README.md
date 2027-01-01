# Study Nook

A focused workspace for tracking a JEE syllabus, keeping study notes, and getting help from NOVA, an AI study tutor.

[![Live demo](https://img.shields.io/badge/Live%20demo-Study%20Nook-C88742?style=flat&logo=vercel&logoColor=white)](https://study-nook-eight.vercel.app/)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat&logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-19-149ECA?style=flat&logo=react&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-6-646CFF?style=flat&logo=vite&logoColor=white)
![Firebase](https://img.shields.io/badge/Firebase-12-FFCA28?style=flat&logo=firebase&logoColor=222)

## Screenshots

**Desktop**

![Study Nook dashboard on desktop](docs/screenshots/landing.png)

**Mobile**

![Study Nook dashboard on mobile](docs/screenshots/mobile.png)

## Features

- Track the built-in Physics, Chemistry, and Mathematics syllabus with chapter groups, configurable completion columns, and progress summaries.
- Keep notes on chapters, including formatted text and images; search subjects, chapters, and notes.
- Organize daily tasks, exam dates, upcoming tests, and study reminders.
- Ask NOVA, the Gemini-powered JEE tutor, text or image questions. NOVA can update tracker items, notes, tasks, exams, and tests; voice input and spoken replies are also supported.
- Sign in with Google to sync data with Firestore. Guest use stores data in the current browser only.
- Connect with friends using friend codes and requests, then view their shared task lists in Study Circle.
- Follow the guided tour, import or export app data, export notes as PDF, and download a progress scorecard image.

## Tech Stack

React 19, TypeScript, Vite 6, Tailwind CSS 4, Firebase Authentication and Firestore, Google Gemini (`@google/genai`), Capacitor 6 for Android, Motion, React Joyride, React Markdown with KaTeX, and `html-to-image`.

## Getting Started

```bash
git clone https://github.com/SanjayButCodes/Study-Nook.git
cd Study-Nook
npm install
cp .env.example .env
npm run dev
```

Vite serves the app at `http://localhost:3000`. Set `GEMINI_API_KEY` in `.env` to enable NOVA locally; Vite's development-only API middleware reads `.env` on the server (`.env` is git-ignored; never put the key in `.env.example`). The `VITE_FIREBASE_*` variables in the template can override the Firebase web-app configuration in `firebase-applet-config.json`; guest mode works without signing in, while cloud sync and friend features require Google sign-in and a configured Firebase project. `APP_URL` is an AI Studio hosting value and is not needed for local Vite development.

`npm test` runs the unit tests for the Gemini proxy, the client and the dev middleware.

## How NOVA talks to Gemini

The browser sends NOVA requests to `/api/gemini`. On Vercel this is a serverless function ([`api/gemini.ts`](api/gemini.ts)) that calls Gemini with the server-only `GEMINI_API_KEY`; local `npm run dev` mounts the same handler in Vite.

- **Vercel:** set `GEMINI_API_KEY` in Project Settings > Environment Variables for both Production and Preview, then redeploy.
- **Allowed origins:** the production site, `http://localhost` (also on ports 3000 and 3456), `https://localhost` and `capacitor://localhost` (the Android app's WebView). To allow another site, such as a Vercel preview, add its exact origin to the optional comma-separated `ALLOWED_ORIGINS` variable (a trailing slash is ignored); preview origins are not allowed automatically.
- **Android:** the WebView has no `/api` of its own, so build with `VITE_API_BASE_URL` set to the deployed site (see below).

To create a production build:

```bash
npm run build
```

## Security notes

- The Gemini key stays on the server: it is never sent to the browser or logged, and it is scrubbed from upstream error text before that text is returned.
- Only `gemini-2.5-flash` and `gemini-2.5-flash-tts` are accepted. Of the request configuration, only a system instruction (up to 20,000 characters), function declarations, the function-calling mode, audio output and a voice name are forwarded.
- Limits: 4 MiB per request body (Vercel itself rejects bodies over 4.5 MB, so very large photos cannot be sent), 256 KiB of text, 60 messages, and a 55 second upstream timeout.
- The origin check only stops other websites from spending the quota through their visitors' browsers. Scripts can omit or forge the `Origin` header, so the rate limit and a Google Cloud quota cap are the real cost controls.
- The rate limit (20 requests per minute per client IP, IPv6 clients per /64) is in memory and best effort; Vercel instances do not share it. Set a quota cap in Google Cloud.

## Android (Capacitor)

Build the web app against the deployed API, sync it into the existing Android project, then open that project in Android Studio:

```bash
VITE_API_BASE_URL=https://study-nook-eight.vercel.app npm run build
npx cap sync android
npx cap open android
```

## Project Structure

```text
src/                 App, Firebase setup, tracker data, and services
  services/          Gemini client (calls /api/gemini)
  lib/               Shared utilities
api/                 Vercel serverless function that proxies Gemini
tests/               Unit tests (npm test)
public/              Web assets
android/             Capacitor Android project
docs/screenshots/    README screenshots
firestore.rules      Firestore access rules
capacitor.config.ts  Capacitor app configuration
```

## Author

[Sanjay Deep Gangishetty](https://github.com/SanjayButCodes)