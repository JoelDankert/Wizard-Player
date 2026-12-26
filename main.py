import os, threading, time, json, sys
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlsplit
from pathlib import Path
import time
from queue import Queue

# --- SCORING ---
OFF_PENALTY = 10
POINT_BONUS = 10
HIT_BONUS = 20

# --- ANSI ---
RESET = "\033[0m"; WHITE = "\033[97m"; GREEN = "\033[92m"; RED = "\033[91m"; BOLD = "\033[1m"

# --- WEB ---
WEB_HOST = "0.0.0.0"
WEB_PORT = 8020

WEB_STATE = {
    "cards": 0,
    "players": [],          # [{pref,name}]  (file order preserved)
    "goals": [],
    "reached": [],
    "preview_scores": [],   # mit +o-Bonus (0/0 => +20)
    "events": [],           # [{seq,text,color,ts}]
    "modal": None,          # {"kind":"totals","items":[{place,name,score}]}
    "wait": True,           # Start: warten bis erste Eingabe
    "last_round": None,     # {"items":[{place,name,round_score,total}]}
    "totals": [],           # persistente Totals für Always-on
    # --- NEW: Dealer/Starter in State ---
    "dealer": None,         # {"index": int, "pref": str, "name": str}
    "starter": None,        # {"index": int, "pref": str, "name": str}
    "theme": "dark",        # "light" | "dark"
    "stats": None,          # reserved
    "active_idx": None,     # current autoselect index
    "highlight": True,      # whether to pulse active player
}
_state_lock = threading.Lock()
_event_seq = 0
_command_queue = Queue()
_stdin_reader_started = False
_active_idx = None
_highlight_on = True
_manual_mark_on = False
_goal_set_flags = []
_pulse_info = None

# --- NEW: Global base index for round-1 dealer (0-based) ---
_start_dealer_index = 0

# ----- helpers -----
def _ensure_players_for_web(players):
    out = []
    for p in players:
        if not isinstance(p, (list, tuple)) or len(p) < 2:
            continue
        pref = str(p[0])
        name = str(p[1]).strip()
        out.append({"pref": pref, "name": name})
    return out

def _mk_player_obj(players, idx):
    pref, name = players[idx]
    return {"index": idx, "pref": str(pref), "name": str(name).strip()}

def _compute_dealer_and_starter(cards, players):
    if not players:
        return None, None
    n = len(players)
    base = _start_dealer_index % n
    # round with `cards` uses offset (cards - 1)
    off = max(0, int(cards) - 1)
    dealer_idx = (base + off) % n
    starter_idx = (dealer_idx + 1) % n
    return _mk_player_obj(players, dealer_idx), _mk_player_obj(players, starter_idx)

def score_round_per_player(goals, reached):
    scores = []
    for g, r in zip(goals, reached):
        if r == g:
            if g == 0:
                score = HIT_BONUS
            else:
                score = (r * POINT_BONUS) + HIT_BONUS
        elif r < g:
            score = -(g - r) * OFF_PENALTY
        else:
            score = -(r - g) * OFF_PENALTY
        scores.append(score)
    return scores

def score_preview_with_bonus(goals, reached):
    scores = []
    for g, r in zip(goals, reached):
        if r < g:
            scores.append(-(g - r) * OFF_PENALTY)
        elif r == g:
            if g == 0:
                scores.append(HIT_BONUS)
            else:
                scores.append(r * POINT_BONUS + HIT_BONUS)
        else:
            scores.append(-(r - g) * OFF_PENALTY)
    return scores

def update_web_state(cards, players, goals, reached):
    # --- extended: also compute dealer & starter based on FILE ORDER and base index
    dealer, starter = _compute_dealer_and_starter(cards, players)
    # expire pulse if needed
    global _pulse_info
    with _state_lock:
        if _pulse_info and _pulse_info.get("expires", 0) < time.time():
            _pulse_info = None
    with _state_lock:
        WEB_STATE["cards"] = cards
        WEB_STATE["players"] = _ensure_players_for_web(players)  # preserves file order as provided
        WEB_STATE["goals"] = list(goals)
        WEB_STATE["reached"] = list(reached)
        WEB_STATE["preview_scores"] = score_preview_with_bonus(goals, reached)
        WEB_STATE["dealer"] = dealer
        WEB_STATE["starter"] = starter
        WEB_STATE["active_idx"] = _active_idx
        WEB_STATE["highlight"] = _highlight_on
        WEB_STATE["pulse"] = dict(_pulse_info) if _pulse_info else None

def push_event(text, color="gray", particles=False):
    global _event_seq
    with _state_lock:
        _event_seq += 1
        WEB_STATE["events"].append({
            "seq": _event_seq,
            "text": text,
            "color": color,
            "ts": time.time(),
            "particles": particles
        })
        if len(WEB_STATE["events"]) > 100:
            WEB_STATE["events"] = WEB_STATE["events"][-100:]

def set_wait(active: bool):
    with _state_lock:
        WEB_STATE["wait"] = bool(active)

def set_modal_totals(items):
    with _state_lock:
        WEB_STATE["modal"] = {"kind": "totals", "items": items}

def set_modal_stats(series):
    with _state_lock:
        WEB_STATE["modal"] = {"kind": "stats", "series": series}

def clear_modal():
    with _state_lock:
        WEB_STATE["modal"] = None

def set_last_round_summary(items_or_none):
    with _state_lock:
        WEB_STATE["last_round"] = items_or_none

def set_theme(mode: str):
    with _state_lock:
        WEB_STATE["theme"] = "dark" if str(mode).lower() == "dark" else "light"

def set_totals(players, totals_list):
    with _state_lock:
        WEB_STATE["totals"] = [
            {"name": (name.strip() or pref.upper()), "score": int(score)}
            for (pref, name), score in zip(players, totals_list)
        ]

def recompute_and_push_totals(name, players):
    totals = compute_totals_from_file(name, players)
    set_totals(players, totals)

def enqueue_command(source, text):
    # Unified command ingestion from terminal/web
    _command_queue.put({
        "source": source,
        "text": str(text or "")
    })

def set_active_index(idx):
    global _active_idx
    with _state_lock:
        _active_idx = int(idx) if idx is not None else None
        WEB_STATE["active_idx"] = _active_idx

def set_highlight(flag: bool):
    global _highlight_on
    with _state_lock:
        _highlight_on = bool(flag)
        WEB_STATE["highlight"] = _highlight_on

def set_manual_mark(flag: bool):
    global _manual_mark_on
    _manual_mark_on = bool(flag)
    set_highlight(_manual_mark_on)

def set_pulse(idx=None, color=None, duration=5):
    """Set a temporary pulse highlight for a player."""
    global _pulse_info
    with _state_lock:
        if idx is None or color is None:
            _pulse_info = None
            WEB_STATE["pulse"] = None
            return
        expires = time.time() + max(0.1, duration)
        _pulse_info = {"idx": int(idx), "color": str(color), "expires": expires}
        WEB_STATE["pulse"] = dict(_pulse_info)

def reset_goal_flags(players):
    global _goal_set_flags
    set_manual_mark(False)
    _goal_set_flags = [False for _ in players]
    set_highlight(False)

def mark_goal_set(idx, players):
    global _goal_set_flags
    if idx is None or idx < 0 or idx >= len(players):
        return
    if not _goal_set_flags:
        reset_goal_flags(players)
    if idx < len(_goal_set_flags):
        _goal_set_flags[idx] = True
    if not _highlight_on:
        set_highlight(True)
    if all(_goal_set_flags) and _goal_set_flags and not _manual_mark_on:
        set_highlight(False)

def is_wait_active():
    with _state_lock:
        return bool(WEB_STATE.get("wait"))

# ----- HTTP -----
class WizHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args): return

    def _send_bytes(self, code, data: bytes, ctype="text/plain; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def _send_file(self, filename: str, fallback: str = ""):
        p = Path(filename)
        if p.exists():
            data = p.read_bytes()
            if filename.endswith(".html"): ctype = "text/html; charset=utf-8"
            elif filename.endswith(".css"): ctype = "text/css; charset=utf-8"
            elif filename.endswith(".js"): ctype = "application/javascript; charset=utf-8"
            else: ctype = "application/octet-stream"
            self._send_bytes(200, data, ctype)
        else:
            self._send_bytes(200, fallback.encode("utf-8"), "text/plain; charset=utf-8")

    def do_GET(self):
        path = urlsplit(self.path).path
        if path.startswith("/sounds/"):
            return self._send_file(path.lstrip("/"))
        if path in ("/", "/index.html"): return self._send_file("index.html", "<h1>index.html fehlt</h1>")
        if path == "/styles.css": return self._send_file("styles.css", "/* styles.css fehlt */")
        if path == "/script.js": return self._send_file("script.js", "// script.js fehlt")
        if path == "/state":
            with _state_lock:
                snapshot = dict(WEB_STATE)
                now = time.time()
                snapshot["events"] = [e for e in snapshot.get("events", []) if now - e["ts"] < 300]
            return self._send_bytes(200, json.dumps(snapshot, ensure_ascii=False).encode("utf-8"),
                                    "application/json; charset=utf-8")
        self.send_response(404); self.end_headers()

    def do_POST(self):
        path = urlsplit(self.path).path
        if path != "/command":
            self.send_response(404); self.end_headers(); return

        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length) if length > 0 else b""
        cmd = ""
        ctype = (self.headers.get("Content-Type") or "").lower()
        try:
            if "application/json" in ctype:
                obj = json.loads(raw.decode("utf-8") or "{}")
                if isinstance(obj, dict):
                    cmd = str(obj.get("command", "") or "")
            else:
                cmd = raw.decode("utf-8")
        except Exception:
            cmd = ""

        cmd = cmd.rstrip("\n")
        if len(cmd) > 128:
            return self._send_bytes(400, b'{"error":"too_long"}', "application/json; charset=utf-8")

        enqueue_command("web", cmd)
        return self._send_bytes(202, b'{"status":"queued"}', "application/json; charset=utf-8")

def start_web_server():
    def run():
        httpd = ThreadingHTTPServer((WEB_HOST, WEB_PORT), WizHandler)
        print(f"{WHITE}Webview auf Port {WEB_PORT} aktiv.{RESET}")
        httpd.serve_forever()
    threading.Thread(target=run, daemon=True).start()

# ----- Terminal-Logik -----
def clear(): os.system("clear")

def open_wiz(name, ind):
    filename = f"rounds/{name}.wiz"
    with open(filename, "r", encoding="utf-8") as f: content = f.read()
    parts = content.split("\n\n", 1)
    if len(parts) < 2: parts.append("")
    return parts[ind].splitlines()

def append_game(name, game):
    filename = f"rounds/{name}.wiz"
    with open(filename, "r", encoding="utf-8") as f: content = f.read()
    parts = content.split("\n\n", 1)
    players, games = (parts[0], "") if len(parts) == 1 else parts
    new_line = " ".join(game)
    games = (games.strip() + "\n" + new_line).strip()
    new_content = players.strip() + "\n\n" + games.strip() + "\n"
    with open(filename, "w", encoding="utf-8") as f: f.write(new_content)

def init_var_players(name):
    # Preserve FILE ORDER exactly as listed
    player_lines = open_wiz(name, 0)
    players = []
    for line in player_lines:
        if not line: continue
        a = line[0]; b = line[1:]
        players.append([a, b])
    return players

def find_associating(players, gm, isgoal):
    for i, player in enumerate(players):
        if isgoal:
            if player[0] == gm[0]: return i
        else:
            if len(gm) > 1 and player[0] == gm[1]: return i
    return -1

def build_initial_state(players):
    goals = [0 for _ in players]; reached = [0 for _ in players]; return goals, reached

def push_event_token(template, color, players, idx):
    pname = players[idx][1].strip() or players[idx][0].upper()
    push_event(template.format(spieler=pname), color)

def apply_game_step(players, gm, goals, reached):
    if not gm:
        return None

    # check auf "jj" (Partikel-Event)
    particles = False
    token = gm
    if len(gm) >= 2 and gm[0] == gm[1]:
        particles = True
        token = gm[0] + gm[2:]   # doppeltes Prefix auf normales Kürzel reduzieren

    if token[0] == '.':
        idx = find_associating(players, token, False)
        if idx != -1:
            reached[idx] -= 1
            push_event_token("{spieler} Punkt verloren", "red", players, idx)
            set_wait(False)
        return None

    idx = find_associating(players, token, True)
    if idx == -1:
        return None

    if not token[1:].isdigit():
        # Stapelaufnahme
        reached[idx] += 1
        g = goals[idx]
        r = reached[idx]
        pname = players[idx][1].strip() or players[idx][0].upper()

        if g > 0 and r == g:
            text = f"{pname} hat die Stiche erreicht"
        elif r > g:
            text = f"{pname} hat die Stiche überschritten"
        else:
            text = f"{pname} nimmt den Stapel"

        push_event(text, "gold", particles=particles)   # <--- hier Flag setzen
        set_wait(False)
        set_pulse(idx, "gold", duration=5)
        if not _manual_mark_on:
            set_highlight(False)

    else:
        # Zielansage
        goals[idx] = int(token[1:] or 0)
        label = "Stich" if goals[idx] == 1 else "Stiche"
        push_event_token(f"{{spieler}} zielt {goals[idx]} {label} an", "gray", players, idx)
        set_wait(False)
        return idx

    return None


def render(cards, players, goals, reached):
    update_web_state(cards, players, goals, reached)
    clear(); print(f"{WHITE}cards: {cards}{RESET}")
    asso = [[x, goals[i], reached[i]] for i, x in enumerate(players)]
    asso = sorted(asso, key=lambda x: x[1], reverse=True)
    lines = []
    for ass in asso:
        goal, done = ass[1], ass[2]
        if done == goal:
            ratio = f"{GREEN}{done}/{goal}{RESET}"
        elif done > goal:
            ratio = f"{RED}{done}/{goal}{RESET}"
        else:
            ratio = f"{WHITE}{done}/{goal}{RESET}"
        ind = 10 - len(ass[0][1])
        lines.append(f"{WHITE}{ass[0][1] + ind * ' '} {RESET}{ratio}")
    for line in lines:
        print(line)

def tokens_for_round(players, scores):
    return [f"{pref}{sc}" for (pref, _name), sc in zip(players, scores)]

def compute_totals_from_file(name, players):
    lines = open_wiz(name, 1)
    totals_by_pref = {p[0]: 0 for p in players}
    for line in lines:
        if not line.strip(): continue
        for tok in line.split():
            pref = tok[0]
            try: val = int(tok[1:])
            except ValueError: continue
            if pref in totals_by_pref:
                totals_by_pref[pref] += val
    return [totals_by_pref[p[0]] for p in players]

def existing_completed_rounds_count(name):
    return sum(1 for ln in open_wiz(name, 1) if ln.strip())

def build_cumulative_series(name, players):
    lines = open_wiz(name, 1)
    totals_by_pref = {p[0]: 0 for p in players}
    series = {p[0]: [0] for p in players}  # start at 0
    round_idx = 0
    for line in lines:
        if not line.strip(): continue
        round_idx += 1
        for tok in line.split():
            pref = tok[0]
            try:
                val = int(tok[1:])
            except ValueError:
                continue
            if pref in totals_by_pref:
                totals_by_pref[pref] += val
        for pref in totals_by_pref:
            series[pref].append(totals_by_pref[pref])
    out = []
    for pref, name in players:
        disp = name.strip() or pref.upper()
        out.append({"name": disp, "values": series.get(pref, [0])})
    return out

def print_help():
    cmds = [
        ("x", "Stapel holen"),
        ("xn", "Ziel n setzen (n = Zahl)"),
        ("xx", "Wizard-Event + Stapel"),
        ("(Spaces)", "Ziel 0 für aktuellen Spieler"),
        (".x", "Punkt abziehen"),
        ("next", "Runde abschließen"),
        ("view", "Totals anzeigen"),
        ("stats", "Verlaufsgrafik anzeigen"),
        ("start x", "Dealer für Runde 1 setzen"),
        ("dark / light", "Theme umschalten"),
        ("help", "Diese Hilfe"),
        ("exit", "Beenden"),
    ]
    print(f"{WHITE}{BOLD}commands:{RESET}")
    for cmd, desc in cmds:
        print(f"  {WHITE}{cmd:<14}{RESET} {desc}")

def show_totals_sorted(name, players):
    clear()
    totals = compute_totals_from_file(name, players)
    idxs = sorted(range(len(players)), key=lambda i: totals[i], reverse=True)
    print(f"{WHITE}{BOLD}totals:{RESET}")

    prev_score = None
    place = 0
    seen = 0
    items = []
    for i in idxs:
        seen += 1
        score = totals[i]
        if prev_score is None or score != prev_score:
            place = seen   # skip correctly if tie block ends
            prev_score = score

        pref, pname = players[i]
        ind = 10 - len(pname)
        score_color = GREEN if score > 0 else RED if score < 0 else WHITE
        line_left = f"{place}. {pname + ind * ' '}: "
        print(f"{WHITE}{line_left}{RESET}{score_color}{score}{RESET}")
        items.append({"place": place, "name": pname.strip() or pref.upper(), "score": score})

    set_modal_totals(items)
    set_totals(players, totals)
    set_wait(False)


def build_last_round_summary(name, players, round_scores, goals, reached):
    totals = compute_totals_from_file(name, players)
    idxs = sorted(range(len(players)), key=lambda i: totals[i], reverse=True)
    by_index_round = {i: round_scores[i] for i in range(len(players))}

    prev_score = None
    place = 0
    seen = 0
    items = []
    for i in idxs:
        seen += 1
        score = totals[i]
        if prev_score is None or score != prev_score:
            place = seen
            prev_score = score

        pref, pname = players[i]
        items.append({
            "place": place,
            "name": (pname.strip() or pref.upper()),
            "round_score": int(by_index_round.get(i, 0)),
            "total": int(totals[i]),
            "goal": int(goals[i]) if i < len(goals) else 0,
            "reached": int(reached[i]) if i < len(reached) else 0,
        })
    return {"items": items}

def set_start_dealer_index(idx, players):
    global _start_dealer_index
    n = max(1, len(players))
    _start_dealer_index = int(idx) % n

def start_stdin_reader():
    global _stdin_reader_started
    if _stdin_reader_started:
        return
    _stdin_reader_started = True
    def run():
        for line in sys.stdin:
            enqueue_command("terminal", line.rstrip("\n"))
    threading.Thread(target=run, daemon=True).start()

def find_player_index_by_pref(pref_token, players):
    token = str(pref_token or "").strip().lower()
    if not token:
        return -1
    for idx, p in enumerate(players):
        if str(p[0]).strip().lower() == token:
            return idx
    return -1

# --- MAIN LOOP ---
def gameplay_loop(name):
    global _highlight_on
    players = init_var_players(name)  # FILE ORDER preserved here
    completed = existing_completed_rounds_count(name)
    i = completed + 1
    goals, reached = build_initial_state(players)

    set_wait(True)
    set_last_round_summary(None)
    dealer, starter = _compute_dealer_and_starter(i, players)
    autoselect_idx = starter["index"] if starter else 0
    reset_goal_flags(players)
    set_active_index(autoselect_idx)
    set_pulse(None, None)
    update_web_state(i, players, goals, reached)
    recompute_and_push_totals(name, players)

    print(players)
    start_stdin_reader()
    skip_render = False
    modal_open = False
    while 1:
        if not skip_render:
            render(i, players, goals, reached)
        else:
            skip_render = False

        try:
            current_pref = players[autoselect_idx][0]
        except Exception:
            autoselect_idx = 0
            current_pref = players[0][0] if players else ""

        print(f"(autoselect: {current_pref})")
        print("> ", end="", flush=True)
        cmd = _command_queue.get()
        inp_raw = cmd.get("text", "") if isinstance(cmd, dict) else str(cmd or "")
        source = cmd.get("source", "terminal") if isinstance(cmd, dict) else "terminal"
        inp = inp_raw.strip().lower()

        # If a modal is open and user submits an empty command, just close the modal.
        if modal_open and inp == "":
            clear_modal()
            modal_open = False
            continue

        if modal_open and inp not in ("view", "stats"):
            clear_modal()
            modal_open = False

        # Empty command while the start / next-round screen is shown only dismisses it.
        if inp == "" and is_wait_active():
            set_wait(False)
            set_highlight(True)
            continue

        # view/stats also dismiss that screen, so the starting player must be marked afterwards.
        if inp in ("view", "stats") and is_wait_active():
            set_highlight(True)

        if inp == "" and players:
            # number of spaces is the intended tricks; empty line means 0
            spaces = len(inp_raw)  # inp_raw still has the spaces
            goals[autoselect_idx] = spaces
            label = "Stich" if spaces == 1 else "Stiche"
            push_event_token(f"{{spieler}} zielt {spaces} {label} an", "gray", players, autoselect_idx)
            set_wait(False)
            set_active_index(autoselect_idx)
            mark_goal_set(autoselect_idx, players)
            update_web_state(i, players, goals, reached)

            # advance auto-select to next player in file order
            autoselect_idx = (autoselect_idx + 1) % len(players)
            set_active_index(autoselect_idx)
            continue        
        if inp.startswith("start"):
            parts = inp.split()
            if len(parts) >= 2:
                pref_token = parts[1].strip().lower()
                idx = next((k for k, p in enumerate(players) if str(p[0]).strip().lower() == pref_token), -1)
                if idx != -1:
                    set_start_dealer_index(idx, players)
                    set_active_index(autoselect_idx)
                    update_web_state(i, players, goals, reached)
                    dealer, starter = _compute_dealer_and_starter(i, players)
                    autoselect_idx = (starter["index"] if starter else 0)
                    set_active_index(autoselect_idx)
            continue

        if inp == "next":
            scores = score_round_per_player(goals, reached)
            toks = tokens_for_round(players, scores)
            append_game(name, toks)
            lr = build_last_round_summary(name, players, scores, goals, reached)
            set_last_round_summary(lr)
            recompute_and_push_totals(name, players)
            goals, reached = build_initial_state(players)  # reset
            i += 1
            set_wait(True)

            dealer, _starter = _compute_dealer_and_starter(i, players)
            autoselect_idx = (_starter["index"] if _starter else 0)
            reset_goal_flags(players)
            set_active_index(autoselect_idx)
            set_pulse(None, None)
            update_web_state(i, players, goals, reached)  # updates dealer/starter/highlight for upcoming round
            if dealer:
                push_event(f"Nächste Runde gestartet – Geber: {dealer['name']} (Karten: {i})", "gray")
            else:
                push_event("Nächste Runde gestartet", "gray")


        elif inp == "view":
            show_totals_sorted(name, players)
            skip_render = True
            modal_open = True

        elif inp == "help":
            print_help()
            skip_render = True

        elif inp.startswith("mark"):
            parts = inp.split()
            if is_wait_active():
                set_wait(False)
                set_highlight(True)
                update_web_state(i, players, goals, reached)
                continue
            if len(parts) >= 2:
                tgt_idx = find_player_index_by_pref(parts[1], players)
                if tgt_idx != -1:
                    autoselect_idx = tgt_idx
                    set_active_index(autoselect_idx)
                    set_manual_mark(True)
                    update_web_state(i, players, goals, reached)
                    continue
            if _highlight_on and not _manual_mark_on:
                set_highlight(False)
            else:
                set_manual_mark(not _manual_mark_on)
            set_active_index(autoselect_idx)
            update_web_state(i, players, goals, reached)
            continue

        elif inp == "stats":
            series = build_cumulative_series(name, players)
            set_modal_stats(series)
            set_wait(False)
            update_web_state(i, players, goals, reached)
            render(i, players, goals, reached)  # ensure terminal refresh
            skip_render = True
            modal_open = True

        elif inp == "exit":
            return
        else:
            if inp in ("dark", "light"):
                set_theme(inp)
                set_active_index(autoselect_idx)
                update_web_state(i, players, goals, reached)
                continue
            goal_set_idx = apply_game_step(players, inp_raw, goals, reached)
            if goal_set_idx is not None:
                mark_goal_set(goal_set_idx, players)
            update_web_state(i, players, goals, reached)

            def _resolve_target_index(raw):
                if not raw:
                    return -1
                t = raw
                if len(t) >= 2 and t[0] == t[1]:
                    t = t[0] + t[2:]
                if t[0] == '.' and len(t) > 1:
                    return find_associating(players, t, False)
                return find_associating(players, t, True)

            tgt = _resolve_target_index(inp_raw.strip())
            if tgt != -1 and players:
                autoselect_idx = (tgt + 1) % len(players)
                set_active_index(autoselect_idx)
            elif players:
                autoselect_idx = (autoselect_idx + 1) % len(players)
                set_active_index(autoselect_idx)

# --- ENTRY ---
start_web_server()
time.sleep(1)
# Always start in play mode; new-game creation removed from prompt
name = input("title\n> ").strip()
gameplay_loop(name)
