const $ = id => document.getElementById(id);
const $root = document.documentElement;
const $roundInfo = $("roundInfo");
const $trickInfo = $("trickInfo");
const $players = $("players");
const $banner = $("eventBanner");
const $bannerCard = $("bannerCard");
const $modal = $("modal");
const $modalContent = $("modalContent");
const $wait = $("wait");
const $waitCard = $("waitCard");
const $waitSummary = $("waitSummary");
const $waitBody = $("waitBody");
const $scoresBody = $("scoresBody");
const sounds = {
    goal: new Audio("sounds/goal.mp3"),
    stack: new Audio("sounds/stack.mp3"),
    roundEnd: new Audio("sounds/roundend.mp3"),
    applause: new Audio("sounds/applause.mp3"),
    sad: new Audio("sounds/sad.mp3"),
    wizard: new Audio("sounds/wizard.mp3"),   // NEU
};

let lastSeq = 0;
let initialized = false;
let latestState = null;

// Queue für Events (alle nacheinander)
const eventQueue = [];
let bannerOpen = false;
let hideTimer = null;

/* ————— Helpers ————— */
const PATTERNS = 8;
const EMOJI = /^(?:\p{Emoji_Presentation}|\p{Emoji}\uFE0F)\p{Emoji_Modifier}?(?:\u200D\p{Emoji}\uFE0F?\p{Emoji_Modifier}?)*/u;

function el(tag, cls, text){
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
}
function svgEl(tag, attrs = {}){
    const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    return e;
}
function hat(){
    const svg = svgEl("svg", { viewBox: "0 0 100 100" });
    svg.append(svgEl("use", { href: "#hat" }));
    return svg;
}
function normalizeName(s){
    return String(s ?? "").trim().replace(/\s+/g, " ");
}
function nameKey(s){
    return normalizeName(s).toLowerCase();
}
/** "🤖Joel" → { avatar: "🤖", name: "Joel" } */
function splitName(s){
    const raw = normalizeName(s);
    const m = raw.match(EMOJI);
    return m ? { avatar: m[0], name: raw.slice(m[0].length).trim() } : { avatar: "", name: raw };
}
function displayName(p){
    return normalizeName(p.name) || (p.pref || "").toUpperCase();
}
/** Strichmuster im Verlauf: Position in der Rundendatei. */
function patternOf(name){
    const i = ((latestState || {}).players || []).findIndex(p => nameKey(displayName(p)) === nameKey(name));
    return Math.max(0, i) % PATTERNS;
}
function signed(v){
    return `${v >= 0 ? "+" : ""}${v}`;
}
/** Baut nur neu, wenn sich etwas geändert hat, sonst starten Animationen bei jedem Poll neu. */
function changed(target, data){
    const sig = JSON.stringify(data);
    if (target.dataset.sig === sig) return false;
    target.dataset.sig = sig;
    return true;
}

function playSound(name, volume = 1.0) {
    const s = sounds[name];
    if (s) {
        const clone = s.cloneNode();
        clone.volume = volume;
        clone.play().catch(()=>{});
    }
}
function playGoalChimes(count, gapMs = 180){
    const n = Math.max(0, Math.min(20, Number(count) || 0));
    for (let i = 0; i < n; i++){
        setTimeout(() => playSound("goal", 1), i * gapMs);
    }
}
function triggerParticles(avatarEmoji){
    const overlay = el("div", "wizard-overlay");
    const card = el("div", "card wizard-card");
    card.append(hat(), el("div", "wizard-word", "Wizard"));
    overlay.append(card);

    const container = el("div", "particles");
    for (let i = 0; i < 70; i++){
        const p = el("div", "card particle");
        if (avatarEmoji && Math.random() < 0.5) p.textContent = avatarEmoji;
        else p.append(hat());
        const fromLeft = Math.random() < 0.5;
        p.style.top = `${-10 + Math.random() * 110}%`;
        p.style[fromLeft ? "left" : "right"] = "-12vmin";
        p.style.setProperty("--dx", `${(fromLeft ? 1 : -1) * (30 + Math.random() * 80)}vw`);
        p.style.setProperty("--dy", `${-20 + Math.random() * 50}vh`);
        p.style.setProperty("--rot", `${-540 + Math.random() * 1080}deg`);
        p.style.animation = `zap ${1.5 + Math.random() * 0.8}s ease-out ${Math.random() * 0.8}s forwards`;
        container.append(p);
    }
    document.body.append(container, overlay);
    setTimeout(() => overlay.remove(), 1800);
    setTimeout(() => container.remove(), 5000);
}

/* ————— Verlauf ————— */
function renderStatsChart(modalState){
    const wrap = el("div", "stats-wrap");
    wrap.append(el("h2", null, "Verlauf"));
    const series = Array.isArray(modalState?.series) ? modalState.series : [];
    if (!series.length){
        wrap.append(el("div", "muted", "Keine Daten"));
        return wrap;
    }

    const maxLen = Math.max(...series.map(s => (s.values || []).length));
    const allVals = series.flatMap(s => s.values || []);
    const maxV = Math.max(1, ...allVals);
    const minV = Math.min(0, ...allVals);
    const w = 1600, h = 660, left = 80, right = 80, top = 30, bottom = 50;
    const xFor = i => left + (i / Math.max(1, maxLen - 1)) * (w - left - right);
    const yFor = v => h - bottom - ((v - minV) / (maxV - minV)) * (h - top - bottom);
    const svg = svgEl("svg", { viewBox: `0 0 ${w} ${h}`, class: "stats-chart" });
    const text = (x, y, anchor, content, cls) => {
        const t = svgEl("text", { x, y, "text-anchor": anchor });
        if (cls) t.setAttribute("class", cls);
        t.textContent = content;
        svg.append(t);
    };

    // Runde Schritte, die Null ist immer eine Linie
    const step = [10, 20, 50, 100, 200, 500, 1000].find(s => (maxV - minV) / s <= 7) || 2000;
    for (let v = Math.ceil(minV / step) * step; v <= maxV; v += step){
        svg.append(svgEl("line", { x1: left, x2: w - right, y1: yFor(v), y2: yFor(v), class: v === 0 ? "zero" : "grid" }));
        text(left - 14, yFor(v) + 8, "end", v);
    }
    for (let i = 1; i < maxLen; i++) text(xFor(i), h - 10, "middle", i);

    const ends = [], knots = [];
    const stride = Math.max(3, Math.ceil(maxLen / 5));
    for (const s of series){
        const vals = s.values || [];
        if (!vals.length) continue;
        const c = patternOf(s.name);
        const line = svgEl("polyline", { points: vals.map((v, i) => `${xFor(i)},${yFor(v)}`).join(" "), class: `curve d${c}` });
        svg.append(line);
        const { avatar, name } = splitName(s.name);
        // Emoji auch unterwegs auf der Linie, pro Spieler versetzt
        if (avatar) for (let i = 1 + c % stride; i < vals.length - 1; i += stride) knots.push({ x: xFor(i), y: yFor(vals[i]), avatar });
        ends.push({ y: yFor(vals[vals.length - 1]), label: avatar || name.slice(0, 2), name, avatar, c, total: vals[vals.length - 1] });
    }
    for (const k of knots){
        svg.append(svgEl("circle", { cx: k.x, cy: k.y, r: 24, class: "knot" }));
        text(k.x, k.y + 12, "middle", k.avatar, "mid");
    }
    // Avatare am Linienende, ohne Überlappung
    ends.sort((a, b) => a.y - b.y);
    const gap = 42;
    ends.forEach((e, i) => { e.ly = i ? Math.max(e.y, ends[i - 1].ly + gap) : e.y; });
    for (let i = ends.length - 1, limit = h - bottom; i >= 0; i--, limit -= gap) ends[i].ly = Math.min(ends[i].ly, limit);
    for (const e of ends) text(w - right + 14, e.ly + 13, "start", e.label, "end");
    wrap.append(svg);

    const legend = el("div", "stats-legend");
    for (const e of [...ends].sort((a, b) => b.total - a.total)){
        const item = el("span", null, `${e.avatar} ${e.name}`.trim());
        item.append(el("b", null, e.total));
        legend.append(item);
    }
    wrap.append(legend);
    return wrap;
}

/* ————— Tabellen ————— */
function renderStandings(tbody, rows, showRound = false){
    if (!changed(tbody, rows)) return;

    // Schwellen für die Zeichen: ⇑ beste Runde, ⇓ schlechteste, ⇅ vorne dabei aber schwache Runde, ⤵ unterschätzt
    const sorted = list => list.filter(Number.isFinite).sort((a, b) => a - b);
    const rounds = showRound ? sorted(rows.map(r => Number(r.round_score))) : [];
    const totals = sorted(rows.map(r => Number(r.total ?? r.score)));
    const minRound = rounds[0], maxRound = rounds[rounds.length - 1];
    const bottom30 = rounds[Math.max(0, Math.floor(rounds.length * 0.3) - 1)];
    const top50 = totals[Math.floor(totals.length * 0.5)];

    tbody.textContent = "";
    for (const row of rows){
        const tr = el("tr");
        const { avatar, name } = splitName(row.name);
        const total = Number(row.total ?? row.score ?? 0);

        const pos = el("td");
        pos.append(el("span", "place", row.place ?? ""));
        const who = el("td", "who");
        if (avatar) who.append(el("span", "emo", avatar));
        who.append(name);
        tr.append(pos, who);

        if (showRound){
            const v = Number(row.round_score ?? 0);
            const marks = [];
            if (v < 0 && v <= bottom30 && total >= top50) marks.push("⇅");
            if (Number(row.goal) < Number(row.reached)) marks.push("⤵");
            if (marks.length) who.append(el("span", "mark", marks.join(" ")));

            const score = el("td", `num ${v > 0 ? "plus" : v < 0 ? "minus" : ""}`, signed(v));
            if (v === maxRound && v > 0) score.append(" ⇑");
            if (v === minRound && v < 0) score.append(" ⇓");
            tr.append(score);
        }
        tr.append(el("td", "num total", total));
        tbody.append(tr);
    }
}

function computeStandings(state){
    // Key = normalisierter Name (lowercased), Value = total
    const totalsByKey = new Map();
    const displayNameByKey = new Map();

    const setTotal = (name, total) => {
        const key = nameKey(name);
        totalsByKey.set(key, Number(total) || 0);
        if (!displayNameByKey.has(key)) displayNameByKey.set(key, normalizeName(name));
    };

    // Sammle Totals aus allen möglichen Quellen (Priorität egal, wird später sortiert)
    if (Array.isArray(state.totals)) {
        for (const r of state.totals) setTotal(r.name, r.score);
    }
    if (state.last_round && Array.isArray(state.last_round.items)) {
        for (const r of state.last_round.items) setTotal(r.name, r.total);
    }
    if (state.modal && state.modal.kind === "totals" && Array.isArray(state.modal.items)) {
        for (const r of state.modal.items) setTotal(r.name, r.score);
    }

    let rows = [];

    // Wenn Spieler-Infos da sind, nutze sie als Basis (damit auch Spieler ohne Totals angezeigt werden)
    if (Array.isArray(state.players) && state.players.length) {
        rows = state.players.map(p => {
            const display = normalizeName(p.name) || (p.pref || "").toUpperCase();
            const key = nameKey(p.name || p.pref);
            const total = totalsByKey.has(key) ? totalsByKey.get(key) : 0;
            return { name: display, total };
        });
    } else {
        // Falls noch keine Spieler im State → direkt Totals-Liste verwenden
        rows = Array.from(totalsByKey.entries()).map(([key, total]) => ({
            name: displayNameByKey.get(key) || key,
            total
        }));
    }

    // Sortieren nach Total desc, dann Name
    rows.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

    // Platzierungen vergeben (gleiche Punkte = gleiche Platznummer)
    let prevTotal = null, place = 0;
    for (let i = 0; i < rows.length; i++) {
        if (prevTotal === null || rows[i].total < prevTotal) place = i + 1;
        rows[i].place = place;
        prevTotal = rows[i].total;
    }

    return rows;
}
/* ————— Spielerkarten ————— */
const playerCards = new Map();
function getPlayerCard(key){
    let c = playerCards.get(key);
    if (c) return c;
    const card = el("article", "player");
    const face = el("div", "card face");
    const bottom = el("div", "bottom");
    c = {
        card, name: el("div", "name"), avatar: el("div", "avatar"), fraction: el("div", "fraction"),
        pips: el("div", "pips"), pill: el("div", "pill"), lastPulse: "",
    };
    bottom.append(c.pips, c.pill);
    const ring = el("div", "ring");
    ring.append(el("i"));
    face.append(el("div", "shine"), c.name, c.avatar, c.fraction, bottom);
    card.append(ring, face);
    playerCards.set(key, c);
    return c;
}

function renderPips(box, goal, reached){
    const before = box.dataset.sig ? JSON.parse(box.dataset.sig)[1] : reached;
    if (!changed(box, [goal, reached])) return;
    const n = Math.max(goal, reached);
    box.textContent = "";
    // Ab acht Stichen rücken die Kärtchen zusammen
    box.style.setProperty("--gap", `calc(var(--u) * ${(Math.min(7.2, 47 / Math.max(1, n - 1)) - 6).toFixed(2)})`);
    for (let i = 0; i < n; i++){
        const kind = i >= reached ? "" : i < goal ? " got" : " extra";
        box.append(el("i", `pip${kind}${i >= before && i < reached ? " new" : ""}`));
    }
}

/** Wählt die Aufteilung mit den größten Karten und setzt sie; verschobene Karten gleiten an ihren Platz. */
let order = [];
function layoutCards(animate){
    const n = order.length, W = $players.clientWidth, H = $players.clientHeight;
    if (!n || !W || !H) return;
    const gap = Math.max(12, Math.min(W, H) * 0.035);
    let best = null;
    for (let cols = 1; cols <= n; cols++){
        const rows = Math.ceil(n / cols);
        const maxW = (W - gap * (cols + 1)) / cols, maxH = (H - gap * (rows + 1)) / rows;
        const w = Math.min(maxW, maxH * 1.75), h = Math.min(maxH, w * 1.25);
        const u = Math.min(w / 100, h / 74);
        if (!best || u > best.u * 1.03) best = { cols, rows, w, h, u };
    }
    const { cols, rows, w, h, u } = best;
    $players.style.setProperty("--u", `${u}px`);
    const top = (H - rows * h - (rows - 1) * gap) / 2;
    order.forEach((c, i) => {
        const row = Math.floor(i / cols);
        const inRow = Math.min(cols, n - row * cols);
        const x = (W - inRow * w - (inRow - 1) * gap) / 2 + (i % cols) * (w + gap);
        const y = top + row * (h + gap);
        const dx = c.x - x, dy = c.y - y;
        Object.assign(c.card.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
        if (animate && c.x != null && (Math.abs(dx) > 1 || Math.abs(dy) > 1) && c.card.animate){
            c.card.animate([{ transform: `translate(${dx}px,${dy}px)` }, { transform: "none" }],
                { duration: 450, easing: "cubic-bezier(.3,1.2,.4,1)" });
        }
        c.x = x; c.y = y;
    });
}
if (window.ResizeObserver) new ResizeObserver(() => layoutCards(false)).observe($players);
else window.addEventListener("resize", () => layoutCards(false));

function renderPlayers(state){
    const activeIdx = Number.isInteger(state.active_idx) ? state.active_idx : -1;
    const pulse = state.pulse && Number(state.pulse.expires || 0) > Date.now() / 1000 ? state.pulse : null;

    // Nach Ansage absteigend
    const players = (state.players || []).map((p, i) => ({
        i, name: displayName(p),
        goal: (state.goals || [])[i] ?? 0,
        reached: (state.reached || [])[i] ?? 0,
        points: (state.preview_scores || [])[i] ?? 0,
    })).sort((a, b) => b.goal - a.goal);

    const seen = new Set();
    const next = players.map(p => {
        const key = `${p.i}:${nameKey(p.name)}`;
        const c = getPlayerCard(key);
        const { avatar, name } = splitName(p.name);
        seen.add(key);

        c.name.textContent = name;
        c.avatar.textContent = avatar;
        if (changed(c.fraction, [p.reached, p.goal])){
            c.fraction.textContent = p.reached;
            c.fraction.append(el("span", null, `/${p.goal}`));
            c.fraction.classList.toggle("long", c.fraction.textContent.length > 4);
        }
        c.pill.textContent = signed(p.points);
        renderPips(c.pips, p.goal, p.reached);

        // Wer dran ist: immer blau. Stapel geholt: Farbe aus dem Terminal.
        const isActive = state.highlight !== false && p.i === activeIdx;
        const isPulse = !!pulse && Number(pulse.idx) === p.i;
        if (isActive) c.lastPulse = "blue";
        else if (isPulse) c.lastPulse = pulse.color === "gold" ? "gold" : "blue";
        const status = p.reached < p.goal ? "under" : p.reached === p.goal ? "ok" : "over";
        const cls = ["player", status];
        if (isActive) cls.push("active");
        if (isActive || isPulse) cls.push("pulse");
        if (c.lastPulse) cls.push(`pulse-${c.lastPulse}`);
        if (c.card.className !== cls.join(" ")) c.card.className = cls.join(" ");
        if (!c.card.parentNode) $players.append(c.card);
        return c;
    });
    for (const [key, c] of playerCards){
        if (!seen.has(key)){ c.card.remove(); playerCards.delete(key); }
    }
    if (next.length !== order.length || next.some((c, i) => c !== order[i])){
        order = next;
        layoutCards(true);
    }
}

/* ————— Render ————— */
function setInfo(target, label, value){
    if (!changed(target, [label, value])) return;
    target.textContent = "";
    if (value) target.append(el("small", null, label), value);
}

function renderWait(state, cards, maxRounds){
    $wait.classList.toggle("show", !!state.wait);
    if (!state.wait) return;

    const dealer = state.dealer ? displayName(state.dealer) : "";
    if (changed($waitCard, [dealer, cards, maxRounds])){
        const { avatar, name } = splitName(dealer);
        $("waitAvatar").textContent = avatar;
        if (!avatar) $("waitAvatar").append(hat());
        $("waitName").textContent = dealer ? name : "Wizard";
        $("waitText").textContent = dealer ? `verteilt ${cards} ${cards === 1 ? "Karte" : "Karten"} …` : "";
    }
    setInfo($("waitRound"), "Runde", dealer ? `${cards} / ${maxRounds}` : "");

    const items = (state.last_round || {}).items || [];
    $waitSummary.classList.toggle("hidden", !items.length);
    if (items.length) renderStandings($waitBody, items, true);
}

function renderModal(state){
    const m = state.modal;
    const known = !!m && (m.kind === "totals" || m.kind === "stats");
    if (known && changed($modalContent, m)){
        $modalContent.textContent = "";
        $modalContent.classList.toggle("totals", m.kind === "totals");
        if (m.kind === "totals"){
            const table = el("table", "table"), body = el("tbody");
            renderStandings(body, computeStandings({ players: [], modal: m }));
            table.append(body);
            $modalContent.append(el("h2", null, "Stand"), table);
        } else {
            $modalContent.append(renderStatsChart(m));
        }
    }
    $modal.classList.toggle("show", known);
}

function render(state){
    latestState = state;
    $root.dataset.theme = state.theme === "dark" ? "dark" : "light";

    const n = (state.players || []).length;
    const cards = Number(state.cards) || 0;
    const maxRounds = n ? Math.floor(60 / n) : 0;
    const totalGoals = (state.goals || []).reduce((a, b) => a + (b || 0), 0);
    $root.style.setProperty("--n", Math.max(3, n));

    setInfo($roundInfo, "Runde", n ? `${cards} / ${maxRounds}` : "");
    setInfo($trickInfo, "Stiche", n ? `${totalGoals} / ${cards}` : "");
    renderPlayers(state);
    renderWait(state, cards, maxRounds);
    renderModal(state);
    renderStandings($scoresBody, computeStandings(state));
}

/* ————— Ereignisse ————— */
/** Zu wem gehört "🤖Joel zielt 3 Stiche an"? */
function eventPlayer(text){
    return ((latestState || {}).players || []).map(displayName)
        .filter(name => text.startsWith(name))
        .sort((a, b) => b.length - a.length)[0] || "";
}

function showNextBanner() {
    if (bannerOpen || eventQueue.length === 0) return;
    const e = eventQueue.shift();

    if (/Nächste Runde gestartet/i.test(e.text)) {
        playSound("roundEnd", 0.7);
        setTimeout(showNextBanner, 50);
        return;
    }

    bannerOpen = true;
    const text = normalizeName(e.text);
    const player = eventPlayer(text);
    const who = splitName(player || text);

    const renderBanner = () => {
        const startTime = Date.now();
        const good = /Stiche erreicht/i.test(text);
        const bad = e.color === "red" || /Stiche überschritten/i.test(text);
        const bid = /zielt/i.test(text);
        const count = bid ? parseInt((text.slice(player.length).match(/\d+/) || ["0"])[0], 10) : 0;

        // Neues Element, damit die Karte jedes Mal neu hereinfliegt
        $bannerCard.className = "";
        void $bannerCard.offsetWidth;
        $bannerCard.className = `card banner-card${good ? " good" : bad ? " bad" : ""}`;
        $bannerCard.textContent = "";
        if (who.avatar) $bannerCard.append(el("div", "banner-avatar", who.avatar));
        if (player) $bannerCard.append(el("div", "banner-name", who.name));
        $bannerCard.append(el("div", "banner-message", player ? text.slice(player.length).trim() : who.name));
        if (count > 0){
            // Ein Kärtchen pro Ton
            const pips = el("div", "banner-pips");
            for (let i = 0; i < Math.min(20, count); i++){
                const pip = el("i");
                pip.style.animationDelay = `${i * 180}ms`;
                pips.append(pip);
            }
            $bannerCard.append(pips);
        }
        if (bid){
            const st = latestState || {};
            const totalGoals = (st.goals || []).reduce((a, b) => a + (b || 0), 0);
            $bannerCard.append(el("div", "banner-sub", `${totalGoals} von ${Number(st.cards) || 0} Stichen vergeben`));
        }
        $banner.classList.remove("hidden");

        if (/nimmt den Stapel/i.test(text)) playSound("stack", 1);
        else if (good) { playSound("stack", 1); playSound("applause", 0.2); }
        else if (/Stiche überschritten/i.test(text)) { playSound("stack", 1); playSound("sad", 0.05); }
        else if (bid) playGoalChimes(count);

        if (hideTimer) clearTimeout(hideTimer);
        hideTimer = setTimeout(function cycle() {
            const elapsed = Date.now() - startTime;
            if (eventQueue.length === 0 && elapsed < 1500) {
                hideTimer = setTimeout(cycle, 100);
            } else {
                $banner.classList.add("hidden");
                bannerOpen = false;
                setTimeout(showNextBanner, 50);
            }
        }, 500);
    };

    if (e.particles) {
        playSound("wizard", 0.6);
        triggerParticles(who.avatar);
        setTimeout(renderBanner, 1500);
    } else {
        renderBanner();
    }
}

async function poll(){
    try{
        const res = await fetch("/state", { cache: "no-store" });
        const state = await res.json();
        render(state);
        // Events in Queue
        const all = state.events || [];
        const newest = all.reduce((m, e) => Math.max(m, e.seq || 0), 0);
        if (!initialized){
            lastSeq = newest;
            initialized = true;
        } else {
            // Terminal neu gestartet: Zählung beginnt wieder bei 1
            if (all.length && newest < lastSeq) lastSeq = 0;
            for (const e of all.filter(e => (e.seq || 0) > lastSeq).sort((a, b) => a.seq - b.seq)) eventQueue.push(e);
            if (all.length) lastSeq = newest;
            showNextBanner();
        }
    } catch(_) {
        /* weiterpolling */
    } finally{
        setTimeout(poll, 800);
    }
}

poll();

function toggleFullscreen(){
    if (!document.fullscreenElement){
        document.documentElement.requestFullscreen().catch(()=>{});
    } else {
        document.exitFullscreen().catch(()=>{});
    }
}

// Ein Tap/Klick irgendwo im View toggelt Fullscreen
document.addEventListener("click", toggleFullscreen, { passive: true });

// Global key capture for commands (invisible)
let cmdBuffer = "";
async function sendCommand(cmd){
    try {
        await fetch("/command", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ command: cmd })
        });
    } catch (_) {
        /* ignore; polling keeps UI alive */
    }
}
document.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Enter") {
        e.preventDefault();
        sendCommand(cmdBuffer);
        cmdBuffer = "";
        return;
    }
    if (e.key === "Backspace") {
        e.preventDefault();
        cmdBuffer = cmdBuffer.slice(0, -1);
        return;
    }
    if (e.key === "Escape") {
        cmdBuffer = "";
        return;
    }
    if (e.key.length === 1) {
        cmdBuffer += e.key;
    }
}, { capture: true });
