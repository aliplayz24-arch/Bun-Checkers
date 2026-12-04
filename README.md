# Bun Checkers

A complete checkers game that runs from **one JavaScript file** on [Bun](https://bun.sh). Start it and it opens in your browser. Play the computer, play a friend on the same screen, or play over your Wi-Fi or the internet. It has no npm packages, no build step and no account.

The server, the checkers engine, the AI, the web page and even the QR-code generator are all in `Bun-Checkers.js`.

---

## Features

**Game modes**
* **vs Computer:** three levels (Easy, Medium, Hard) and your choice of Red, Black or random.
* **Pass & Play (local 2-player):** two people on one screen, with an optional auto-flip after each move.
* **Online / LAN multiplayer:** make a party, share the link or scan the QR code, and a friend joins from their own device. Extra people can watch as spectators, and a spectator can take an empty seat if a player drops out.

**Rule variants**
* **Classic American:** men move and jump diagonally forward. A man that reaches the far row becomes a king, and kings move and jump in every diagonal direction.
* **Flying Kings (International-style):** kings slide any distance along a diagonal and can capture from afar. Men can also capture backwards.
* **Anti-Checkers (Giveaway):** the goal is reversed. You win by losing all your pieces or by having no legal move.
* **Optional switches:** **Forced Captures** (on by default) and **Men Capture Backwards** (off by default in Classic).

**Rules the engine enforces**
* Legal-move generation for every variant, with **forced captures** and **multi-jumps**. When a jump can continue, the same piece must keep jumping, and the board highlights it.
* A man that **lands on the crowning row mid-capture is crowned and its turn ends.**
* Wins by capturing every piece or by leaving the opponent without a legal move. In Anti-Checkers this is reversed.
* Draws by **threefold repetition**, by the **40-move rule** (80 half-moves with no capture and no man moved), and by **mutual agreement** in multiplayer games.
* Resign, offer or accept a draw (multiplayer), rematch, and undo (computer and Pass & Play games).
* The server validates every move again before accepting it, so a modified browser cannot make an illegal move.

**Clocks**
* Unlimited, 3+2, 5+0 and 10+0 (minutes + increment in seconds). Running out of time loses the game.

**Interface**
* Works in any modern browser, including phones and tablets.
* Three board themes (Classic Wood, Tournament Green, Modern Slate), optional sound effects and optional board coordinates. Your settings and display name are remembered in your browser.
* Piece counts for both sides, with kings shown separately.
* Move history in algebraic-style notation (`c3-d4` for a move, `c3×e5` for a capture, `(K)` when a man is crowned).
* Highlighted last move and selected piece. Press `F` to flip the board.
* In-game chat with quick emoji reactions in multiplayer rooms.
* Live connection and ping indicators.

**Connecting players**
* **LAN:** the server lists your local network addresses, and the page shows a QR code for the one you pick.
* **Internet:** one click on **Online Link** runs a chain of connection methods (a direct connection first, then free tunnels) and gives you a public link. No sign-in is needed. See [Going online](#going-online-and-what-it-exposes) for what this means.
* **Your own address:** use `--public-url` if you already have a domain or tunnel, or `--tunnel-token` for a permanent Cloudflare tunnel.
* **PIN protection:** every multiplayer room gets a 4-digit PIN that only the host sees. The host tells friends the PIN. Five wrong guesses lock that player out for 15 seconds.
* **Public or private rooms:** public rooms appear in a lobby list for other players on your server. Private rooms are only reachable by code or link.

## The computer opponent

The AI is a classic search engine written from scratch: negamax with alpha-beta pruning, iterative deepening, capture-first move ordering and a time limit per move. Multi-jumps are searched as one continuous turn. It runs inside the server, so it plays the same on every device.

| Level | Max search depth | Thinking time (max) | Notes |
|---|---|---|---|
| Easy (Casual) | 2 | 0.12 s | Adds a lot of random noise and sometimes picks the second-best move |
| Medium (Balanced) | 4 | 0.38 s | Small amount of noise |
| Hard | 6 | 0.9 s | No noise |

The evaluation counts material (men 100, kings 185, or 250 with Flying Kings), then adds small bonuses for controlling the centre, advancing men and keeping back-row defenders. In Anti-Checkers the score is inverted so the AI tries to lose its pieces. If it has only one legal move, it plays it immediately.

It is a hobby engine, not a tournament program. Strong players will beat Hard, but it should still make beginners and casual players think.

---

## Quick start

### Run the script with Bun

1. Install [Bun](https://bun.sh).

   ```bash
   # macOS / Linux
   curl -fsSL https://bun.sh/install | bash

   # Windows (PowerShell)
   powershell -c "irm bun.sh/install.ps1 | iex"
   ```

2. Download `Bun-Checkers.js` (or clone the repository).
3. Run it:

```bash
bun run Bun-Checkers.js
```

Your browser opens at `http://localhost:3002`.

```bash
git clone https://github.com/aliplayz24-arch/Bun-checkers.git
cd Bun-checkers
bun run Bun-Checkers.js
```

There is no `npm install` step. The script only uses Bun and Node's built-in modules.

### Run it as a single program

If you want to share the game with someone who does not have Bun, you can compile it into one executable. See [Building your own executable](#building-your-own-executable).

---

## Command-line options

| Option | What it does |
|---|---|
| `--port 8080` or `--port=8080` | Use this port. Default is `3002`. If you don't pass `--port` and the port is busy, the next 10 ports are tried. With `--port`, only that one is tried. |
| `--no-open` | Don't open the browser automatically. |
| `--lan-only` | Don't start the internet connection. Only your local network can connect. |
| `--public-url https://checkers.example.com` | You already have a public address, so use it instead of starting a tunnel. |
| `--tunnel-token <token>` | Run a named (permanent) Cloudflare tunnel with your token. Use it together with `--public-url`. |

Environment variables:

| Variable | Same as |
|---|---|
| `PORT` | Default port |
| `PUBLIC_URL` | `--public-url` |
| `CLOUDFLARE_TUNNEL_TOKEN` | `--tunnel-token` |

```bash
bun run Bun-Checkers.js --port 8080 --lan-only --no-open
```

## How to play

**Against the computer.** Choose **vs Computer**, pick a difficulty, colour, rule mode and clock, then start. Click a piece, then click where it goes. Red sits at the bottom and moves first.

**Two players on one screen.** Choose **Pass & Play**, then start. Turn on **Auto-Flip Board** if you are sharing a tablet so each player sees their own side.

**With a friend.**
1. Choose the multiplayer tab, set your rules and time control, and click **Create Party + Join Link**. You get a 4-letter room code and a 4-digit PIN.
2. Share the link or show the QR code. Use a **LAN** route if you are on the same Wi-Fi, or click **Online Link** for friends elsewhere.
3. Your friend opens the link (or enters the room code on the **Join** tab), types the PIN you show on screen, and the game begins.
4. Anyone else who joins can watch, and can take an empty seat if one is free.

**Controls**

| Action | How |
|---|---|
| Move | Click a piece, then click a highlighted square |
| Continue a multi-jump | The jumping piece is selected for you. Click its next landing square |
| Flip the board | **⇅ Flip** button or the `F` key |
| Undo | **↶ Undo** (computer and Pass & Play games only) |
| Offer a draw | **½ Draw** (multiplayer only). The opponent can accept or decline |
| Resign | **Resign** button. It asks you to click twice so you don't resign by accident |
| Rematch | Offered when a game ends. In multiplayer, both players must agree |
| Settings | **⚙** button: theme, sound, coordinates |

## Going online, and what it exposes

When you click **Online Link**, or start the program without `--lan-only`, the game tries several ways to make itself reachable from the internet. It stops at the first one that works. Please read this part before you leave it running.

**The order it tries**

1. **Direct connection.** It asks a STUN server for your public IP address and, in parallel, asks your router to open the port using UPnP. If the game can then be reached at `http://<your-public-ip>:<port>`, it uses that. This has the lowest latency, but the link is plain HTTP.
2. **Cloudflare tunnel.** With `--tunnel-token`, it runs your permanent tunnel. Without one, it starts a free Cloudflare Quick Tunnel (`trycloudflare.com`), trying HTTP/2 and then QUIC.
3. **Localtunnel through `bunx`.** It runs `localtunnel`, which gives a `loca.lt` link. Visitors may be asked for a tunnel password, and the game shows the one to enter.
4. **SSH tunnels.** If an `ssh` client is available, it tries Serveo and Pinggy.

If all of them fail, the game tells you and you can retry, use your LAN address, or use `--public-url`.

**What you should know**

* **STUN lookups.** To find your public address, the game sends a small UDP request to `stun.cloudflare.com` and `stun.l.google.com`.
* **UPnP changes your router.** If your router supports UPnP, the game asks it to forward the port, for 1 hour. The mapping is not removed when you quit, but it expires on its own. If you would rather not do this, run with `--lan-only`.
* **First run may download a helper.** Cloudflare tunnels use a program called `cloudflared`. If it isn't installed, it is downloaded once from Cloudflare's official GitHub releases into `~/.bun-checkers/bin`. If you already have `cloudflared` on your `PATH`, that copy is used. The downloaded file is the "latest" release and is **not verified against a checksum**.
* **`bunx` downloads a package.** The localtunnel fallback runs `bunx --yes localtunnel`, which fetches that package from npm.
* **SSH tunnels skip host-key checks.** The Serveo and Pinggy fallbacks run `ssh` with host-key checking turned off so they work without prompts. Only use these on networks and with services you are comfortable trusting.
* **The whole server becomes reachable.** Anyone who has the public link can open the game page. Only multiplayer rooms are PIN-protected. Computer and Pass & Play games are not. Share the link only with people you trust, and stop the program when you are done.
* **The server listens on all network interfaces** (`0.0.0.0`) so other devices on your network can connect. On a public or shared Wi-Fi, run with `--lan-only` or use a network you trust. `--lan-only` stops the internet connection but does not stop other devices on the same network from connecting.
* **Nothing is saved on the server.** Games, rooms and chat live in memory and disappear when the program stops. Your browser keeps only your display name, theme and sound settings.

## Building your own executable

Bun can turn the script into a single program that runs without Bun installed:

```bash
bun build --compile ./Bun-Checkers.js --outfile bun-checkers
```

For other systems, add `--target`:

```bash
bun build --compile --target=bun-windows-x64   ./Bun-Checkers.js --outfile bun-checkers-windows-x64
bun build --compile --target=bun-darwin-arm64  ./Bun-Checkers.js --outfile bun-checkers-macos-arm64
bun build --compile --target=bun-darwin-x64    ./Bun-Checkers.js --outfile bun-checkers-macos-x64
bun build --compile --target=bun-linux-x64     ./Bun-Checkers.js --outfile bun-checkers-linux-x64
bun build --compile --target=bun-linux-arm64   ./Bun-Checkers.js --outfile bun-checkers-linux-arm64
```

See the [Bun documentation](https://bun.sh/docs/bundler/executables) for the full list of targets. Compiled programs accept the same command-line options as the script. The `bunx` tunnel fallback needs Bun itself to be installed, so on a machine without Bun it is skipped and the other methods are used.

**Running a compiled program**

* **Windows:** double-click the `.exe` or run it from a terminal. A console window stays open while the game is running. Closing it stops the server. If Windows SmartScreen warns about an unknown publisher, choose **More info → Run anyway**. Programs you build yourself are not code-signed.
* **macOS:** `chmod +x bun-checkers-macos-arm64`, then `./bun-checkers-macos-arm64`. If macOS blocks it, run `xattr -d com.apple.quarantine bun-checkers-macos-arm64`.
* **Linux:** `chmod +x bun-checkers-linux-x64`, then `./bun-checkers-linux-x64`.

## How it is built

Everything lives in `Bun-Checkers.js`, in three parts:

1. **Checkers engine and AI** (`createCheckersEngine`). Move generation for all variants, game status, evaluation and the alpha-beta search. The server uses it for every move and for the AI.
2. **Web interface** (`HTML_PAGE`). One HTML page with its own CSS and JavaScript, including a built-in QR-code generator, so nothing is loaded from the internet.
3. **Server** (`Bun.serve`). Serves the page and an `/api/info` status endpoint, and communicates through WebSockets with per-message compression and ping/pong latency checks. It manages rooms, clocks, PINs, chat, the AI's moves and the online connection chain.

Only Bun and Node's built-in modules (`os`, `path`, `fs`, `crypto`, `dns`) are used. Network features rely on Bun's own `Bun.serve`, `Bun.udpSocket` and `Bun.spawn`.

## Troubleshooting

| Problem | What to try |
|---|---|
| The browser doesn't open | Open `http://localhost:3002` yourself (use the port shown in the console), or check that you didn't pass `--no-open`. |
| "Port in use" | Use `--port 8080`, or close the other program. |
| A friend on Wi-Fi can't connect | Make sure you are on the same network, use the LAN address shown in the console, and allow the program through your firewall. |
| Several LAN addresses are shown | Pick the one for your Wi-Fi or Ethernet adapter. Virtual adapters (WSL, Docker, VMware, VirtualBox, Tailscale, ZeroTier) are listed last. |
| "All online checks failed" | Check your internet connection. Some networks block tunnels and UDP. Use the LAN link, try **Retry Online Link**, run with `--lan-only`, or use `--public-url` with your own address. |
| Friends see a "Tunnel Password" page | That is the localtunnel fallback. Give them the password shown next to the link in the game. |
| The Online Link stops working after a while | Free tunnels can drop. Click **↻ Repair / New Link** to get a new one. |
| "Wait 15s" when joining | Five wrong PIN guesses trigger a short lockout. Wait, then enter the PIN shown on the host's screen. |
| Can't undo | Undo is only available in computer and Pass & Play games, and only if there is a move to take back. |
| macOS says the app is damaged or from an unidentified developer (compiled build) | Run `xattr -d com.apple.quarantine <file>`, or right-click → Open. |
| Linux says "No such file or directory" when running a compiled binary that exists | You probably built for the wrong libc or architecture. Rebuild with the right `--target`. |

## Contributing

Bug reports and ideas are welcome. If you find a position where the engine allows an illegal move, misses a forced capture or gets a rule wrong, please open an issue with the variant, the options you used and the move list. Ideas that would fit well: more variants (Russian, Brazilian, Pool), saved games or move export, and more board themes.

## License

Bun Checkers is free software, released under the **GNU General Public License**. You can redistribute it and modify it under the terms of the GPL. It is distributed in the hope that it will be useful, but **without any warranty**, without even the implied warranty of merchantability or fitness for a particular purpose.

See the [`LICENSE`](LICENSE) file for the full text.

Copyright © aliplayz24-arch
