# StockPulse

FOP hackathon stock inventory management system — Java backend with an HTML/CSS/JavaScript frontend.

StockPulse is a stock and expiry tracker for a small café. Staff record sales, deliveries and waste; the Manager also adjusts settings and season ranges. Sales draw from the oldest batch first, so the risk view (running out, expiring soon, already expired) reflects what is actually sellable.

## Requirements

- **JDK 21** (the compiler target is 21; `run.bat` expects a JDK 21 installation).
- Either `JAVA_HOME` pointing at the JDK, **or** `java` and `javac` on `PATH`.
  `run.bat` uses `%JAVA_HOME%\bin\javac.exe` and `%JAVA_HOME%\bin\java.exe` when `JAVA_HOME` is set, and only falls back to plain `java`/`javac` when it is not — so in that second case the commands must be on `PATH`. The manual commands below always call `javac`/`java` by name, so they need them on `PATH` regardless of `JAVA_HOME`.
- A web browser. No build tool or framework is needed, and the site has no external dependencies — it runs entirely from the local files. (Only the optional AI advisor needs internet access.)

## Run it

Run these commands from the **project root** — the folder containing `src`, `web` and `data`. Both `web` and `data` are resolved relative to the working directory, so starting the server from somewhere else will not find the site or the data files.

### Windows (one step)

```bat
run.bat
```

`run.bat` deletes `out`, compiles every file under `src`, then starts the server. To use a different port, pass it as the first argument:

```bat
run.bat 8090
```

### Manual (Windows `cmd`)

These are the same steps `run.bat` performs. `out` must exist before the redirect, because `cmd` cannot create a missing folder in `>`.

Compile:

```bat
if not exist out mkdir out
dir /s /b src\*.java > out\sources.txt
javac -encoding UTF-8 -d out @out\sources.txt
del out\sources.txt
```

Start the server:

```bat
java -cp out app.StockPulseApp
```

The optional first argument is the port:

```bat
java -cp out app.StockPulseApp 8090
```

### Manual (macOS / Linux)

Compile:

```bash
mkdir -p out
javac -encoding UTF-8 -d out $(find src -name "*.java")
```

Start the server:

```bash
java -cp out app.StockPulseApp
```

The optional first argument is the port:

```bash
java -cp out app.StockPulseApp 8090
```

### Open the site

The server prints the address it actually bound to:

```
StockPulse is running at http://127.0.0.1:8080
```

Open that address in a browser. It listens on **127.0.0.1 only** — there is no authentication, so it deliberately does not accept connections from the local network.

The default port is **8080**. If that port is busy, the server automatically steps forward (8081, 8082, … up to 8089) and prints the port it ended up on, so **read the banner rather than assuming 8080**. A port passed on the command line is tried first; anything unusable falls back to the default.

Choose **Manager** or **Staff** in the page's role picker to switch what you are allowed to do. This is a demo device, not a login: the role is enforced in the Java backend, but anyone could claim any role.

Press `Ctrl+C` in the terminal to stop the server.

## Data files

All data is saved as plain pipe-delimited text files in **`data/`**, next to `src` and `web`:

| File | Holds |
| --- | --- |
| `items.txt` | Product catalogue |
| `batches.txt` | Stock deliveries and their expiry dates |
| `sales.txt` | Recorded sales and which batches they drew from |
| `waste.txt` | Written-off stock |
| `seasons.txt` | Season names and their month ranges |
| `settings.txt` | Sales window, safety margin, reorder horizon, active season |
| `activity.txt` | Activity log |

Changes are written to these files immediately, so the state survives a restart. If `data/` is missing, the first run creates it and writes the sample café dataset. If a file cannot be read, the server explains which file and line are at fault and refuses to start rather than silently discarding records.

The demo date in Settings is session-only and is never written to `settings.txt`.

## Optional: Gemini AI advisor

The dashboard's briefing uses Google's Gemini API when a key is configured, and falls back to a rule-based summary when it is not.

To enable it, copy the committed example file and put your key in the copy.

**Windows `cmd`:**

```bat
copy ai.properties.example ai.properties
```

**PowerShell:**

```powershell
Copy-Item ai.properties.example ai.properties
```

**macOS / Linux:**

```bash
cp ai.properties.example ai.properties
```

**No terminal:** in File Explorer, open the project folder, right-click `ai.properties.example`, choose **Copy**, then **Paste** in the same folder. Rename the copy from `ai.properties - Copy` to `ai` and change its type to `.properties`; if extensions are hidden, enable *File name extensions* on the View tab first.

Then set the key inside `ai.properties`, replacing the placeholder with your real key:

```
gemini.apiKey=PASTE-YOUR-KEY-HERE
```

Three values count as "no key": the placeholder `PASTE-YOUR-KEY-HERE`, the legacy placeholder `<your-key-here>` (also accepted in any letter case), and a blank or whitespace-only value. Any of these is safe to leave in place while you are not using the advisor. Every other non-blank value is treated as a real key and sent to Google.

Alternatively, leave `ai.properties` alone and set the `GEMINI_API_KEY` environment variable. The key is read at startup in this order:

1. `ai.properties` (`gemini.apiKey`)
2. the environment variable `GEMINI_API_KEY`

`ai.properties` is listed in `.gitignore`, so a real key is never committed; `ai.properties.example` is committed on purpose and must not contain one. Its placeholder value is treated as "not set", so copying the example and exporting `GEMINI_API_KEY` still uses the environment key.

The model defaults to `gemini-3.8-flash`; override it with `gemini.model` in `ai.properties`.

### Without a key

StockPulse runs fully without a key. The briefing endpoint still answers, but honestly:

- `"source": "RULES"` and `"briefing": null` — the text is StockPulse's own rule-based summary, **not** AI output.
- `"unavailable"` explains the reason and what to do about it.

The startup banner reports only **where** the key came from, never the key itself, and the key is never written to the data files or returned by the API.
