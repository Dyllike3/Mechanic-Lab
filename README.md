# Mechanics Lab

A desktop-first browser mechanics trainer created by Ruige Wu for Northeastern University's CS6983 AI Coding Project 1. It offers independent or combined last-hit, dodge and attack-range exercises. The arena uses abstract geometry rather than game assets.

## Features

- Three configurable exercises with per-module difficulty and seven nonempty combinations.
- Right-click movement and A-click attack-move, shared targeting and attack windup.
- Start/end training sessions, performance feedback, saved history and CRUD presets.
- Local browser persistence when available, with the original Claude Artifact storage fallback.

## Run locally

Requires Node.js 18 or newer.

```sh
npm install
npm run dev
```

Use `npm run build` for a static production build and `npm run preview` to check it locally.

The original exported Claude Artifact component is preserved in `src/MechanicsLab.jsx`. The Vite and Tailwind configuration is a later packaging step for repository publication.

## Demo

[Original recorded demo](https://drive.google.com/file/d/1hwnrdl6sdv_RbZrqxjFAinmMOwfUyWvU/view?usp=sharing)

## License

MIT. Mechanics Lab is an independent educational project; it is not affiliated with any game publisher.
