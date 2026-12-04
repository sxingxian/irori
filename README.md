# irori

A calm, private command center for the home. irori runs on your own hub (a Raspberry Pi 5 next to
Home Assistant), keeps everything in the house and works without the internet. Screens, Macs and
phones open it as an installed web app.

This is the foundation: the hub server, its database, PIN sign-in and the app shell. Feature
screens arrive in later releases.

## Run it

Needs Node 22.13 or newer. There is nothing to install: irori uses only what ships with Node.

```sh
npm start          # http://localhost:8080
npm test
```

On first run the PIN is **8888**. irori asks for a new one straight away and opens nothing else
until it is changed.

| Variable      | Default    | What it does                                                                 |
|---------------|------------|------------------------------------------------------------------------------|
| `IRORI_DATA`  | `./data`   | Folder for the database (`irori.db`). Back this up.                          |
| `IRORI_PORT`  | `8080`     | Port the hub listens on.                                                     |
| `IRORI_BIND`  | `0.0.0.0`  | Address to listen on. `0.0.0.0` lets phones on the home network reach it.    |
| `IRORI_HOSTS` | (none)     | Extra host names to answer to, comma separated. IP addresses, `localhost`, `*.local` and `*.ts.net` always work. |

## Weather

Turn it on in Settings by searching for your town. The hub fetches the forecast from
[Open-Meteo](https://open-meteo.com) (free, no account) every 30 minutes and keeps the last one,
so the Now screen still shows a forecast, with its age, when the internet is down. Only the town's
location rounded to about 1 km is sent. Screens never call Open-Meteo themselves.

## Security

- **PIN:** 4 to 8 digits. Repeats (1111, 1212), runs (1234, 7890) and common keypad patterns are
  refused. Stored as a salted scrypt hash.
- **Wrong tries:** after 5, sign-in pauses for 30 seconds, doubling each time up to 15 minutes. The
  count is kept in the database, so restarting the hub does not reset it. Tries are counted before
  the PIN is checked, so sending many guesses at once does not get round the limit.
- **Sessions:** a random 256-bit token in an `HttpOnly`, `SameSite=Strict` cookie. The database
  only keeps a hash of it. Sessions last 30 days from last use. Changing the PIN signs out every
  other screen.
- **Requests:** writes must be JSON and, when the browser names an origin, come from the hub
  itself. Unknown host names are refused, which blocks DNS rebinding. Bodies over 16 KB are refused.
- **Pages:** strict Content Security Policy (no inline script or style, nothing from other sites),
  no framing, no referrer, camera and microphone off. Fonts are bundled, so the app makes no
  outside requests.

Over plain `http` on the home network the PIN crosses the network unencrypted. Remote access and
HTTPS come with Tailscale in the installer release; the cookie is marked `Secure` automatically
when the hub is reached over HTTPS.

## Layout

```
src/index.js    start-up: data folder, database, listen
src/server.js   HTTP: routes, security headers, static files
src/auth.js     PIN policy, lockout, sessions
src/db.js       SQLite (node:sqlite) and migrations
src/weather.js  Open-Meteo forecast: fetch, check, keep, summarise
public/         the app: one HTML page, one CSS file, JS modules, Geist font
test/           node --test
```

## Licence

GNU Affero General Public License v3.0 only (`AGPL-3.0-only`), see [LICENSE](LICENSE). You can use,
change and share irori freely. If you run a changed version as a service for others, you must
offer them its source.

Geist font: SIL Open Font License 1.1, see `public/fonts/Geist-OFL.txt`.
