// 尾牙第二階段：手機搶答後端
// 資料放在 Netlify Blobs（store: weiya-quiz）。每種資料各有固定的寫入者，避免同時改同一個 key：
//   current                 目前遊戲 id              ← 主持人
//   g/<id>/meta             遊戲狀態、計分結果        ← 主持人
//   g/<id>/p/<pid>          參加者（pid = 電話雜湊）  ← 參加者本人
//   g/<id>/a/<q>/<pid>      第 q 題的答案（只能交一次）← 參加者本人
// 電話號碼本身不上傳，只存雜湊與遮罩後的顯示字串。
import { getStore } from "@netlify/blobs";
import type { Config, Context } from "@netlify/functions";

type Meta = {
  id: string; salt: string; title: string; eligible: string[];
  status: "lobby" | "ready" | "open" | "closed" | "scored" | "running" | "done";
  questions?: { q: string; o: string[] }[];   // 自己作答模式：只有題目和選項，不含正確答案
  q: number; total: number; qText: string; qOpts?: string[]; limit: number; startAt: number; closedAt?: number;
  scores: Record<string, Record<string, number>>; // 題號 → { pid: 答對用時毫秒 }
  keys: Record<string, string>;                    // 題號 → 正確答案文字
  createdAt: number;
};

const store = () => getStore({ name: "weiya-quiz", consistency: "strong" });
const json = (d: unknown, status = 200) =>
  Response.json(d, { status, headers: { "cache-control": "no-store" } });

const isPid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const cleanText = (s: unknown, n: number) => String(s ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, n);

async function current(st: ReturnType<typeof store>) {
  const c = (await st.get("current", { type: "json" })) as { id: string } | null;
  if (!c) return null;
  const m = (await st.get(`g/${c.id}/meta`, { type: "json" })) as Meta | null;
  return m;
}
const saveMeta = (st: ReturnType<typeof store>, m: Meta) => st.setJSON(`g/${m.id}/meta`, m);

function publicState(m: Meta, now: number) {
  return {
    id: m.id, title: m.title, salt: m.salt, status: m.status, q: m.q, total: m.total,
    qText: m.qText, qOpts: m.qOpts || [], limit: m.limit, startAt: m.startAt, now,
  };
}

async function listJSON(st: ReturnType<typeof store>, prefix: string) {
  const { blobs } = await st.list({ prefix });
  const rows = await Promise.all(
    blobs.map(async (b) => ({ key: b.key, v: (await st.get(b.key, { type: "json" })) as any })),
  );
  return rows.filter((r) => r.v);
}

export default async (req: Request, _context: Context) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/?/, "");
  const st = store();
  const now = Date.now();
  let body: any = {};
  if (req.method === "POST") {
    try { body = await req.json(); } catch { body = {}; }
  }

  try {
    /* ---------- 參加者 ---------- */
    if (path === "state") {
      const m = await current(st);
      if (!m) return json({ status: "none", now });
      const out: any = publicState(m, now);
      const pid = url.searchParams.get("pid");
      if (isPid(pid)) {
        const me = await st.get(`g/${m.id}/p/${pid}`, { type: "json" });
        out.joined = !!me;
        if (me) {
          out.mask = (me as any).mask;
          const ans = m.q ? await st.get(`g/${m.id}/a/${m.q}/${pid}`, { type: "json" }) : null;
          out.myAnswer = ans;
          out.myCorrect = Object.values(m.scores).filter((s) => s[pid] !== undefined).length;
          if (m.status === "scored" || m.status === "done") out.lastCorrect = m.scores[m.q]?.[pid] !== undefined;
          if (m.questions) { const { blobs } = await st.list({ prefix: `g/${m.id}/pa/${pid}/` }); out.progress = blobs.length; }
        }
      }
      return json(out);
    }

    if (path === "join" && req.method === "POST") {
      const m = await current(st);
      if (!m) return json({ error: "no-game" }, 409);
      const pid = body.pid, mask = cleanText(body.mask, 24);
      if (!isPid(pid)) return json({ error: "bad" }, 400);
      if (!m.eligible.includes(pid)) return json({ error: "not-eligible" }, 403);
      const key = `g/${m.id}/p/${pid}`;
      const old = await st.get(key, { type: "json" });
      if (!old) await st.setJSON(key, { mask, at: now });
      return json({ ok: true, mask: (old as any)?.mask || mask });
    }

    if (path === "answer" && req.method === "POST") {
      const m = await current(st);
      if (!m) return json({ error: "no-game" }, 409);
      const pid = body.pid, q = Number(body.q), text = cleanText(body.text, 60);
      if (!isPid(pid) || !text) return json({ error: "bad" }, 400);
      if (m.status !== "open" || m.q !== q) return json({ error: "closed" }, 409);
      const me = await st.get(`g/${m.id}/p/${pid}`, { type: "json" });
      if (!me) return json({ error: "not-joined" }, 403);
      const ms = now - m.startAt;
      if (ms < 0) return json({ error: "too-early" }, 409);
      if (m.limit && ms > m.limit * 1000 + 1500) return json({ error: "late" }, 409);
      const r = await st.setJSON(`g/${m.id}/a/${q}/${pid}`, { t: text, ms }, { onlyIfNew: true });
      if (!r.modified) return json({ error: "already" }, 409);
      return json({ ok: true, ms });
    }

    /* ---------- 自己作答模式：每個人一題接一題 ---------- */
    if (path === "next" && req.method === "POST") {
      const m = await current(st);
      if (!m || !m.questions) return json({ error: "no-game" }, 409);
      const pid = body.pid;
      if (!isPid(pid)) return json({ error: "bad" }, 400);
      if (m.status !== "running") return json({ error: m.status === "done" ? "finished" : "not-started" }, 409);
      if (now < m.startAt) return json({ error: "too-early", startAt: m.startAt, now }, 409);
      if (!(await st.get(`g/${m.id}/p/${pid}`, { type: "json" }))) return json({ error: "not-joined" }, 403);
      const { blobs } = await st.list({ prefix: `g/${m.id}/pa/${pid}/` });
      const n = blobs.length + 1, total = m.questions.length;
      if (n > total) return json({ done: true, total, now });
      const sk = `g/${m.id}/sv/${pid}/${n}`;
      await st.setJSON(sk, { at: now }, { onlyIfNew: true });
      const sv = (await st.get(sk, { type: "json" })) as { at: number };
      const qq = m.questions[n - 1];
      return json({ n, total, q: qq.q, o: qq.o, servedAt: sv.at, limit: m.limit, now });
    }
    if (path === "answer2" && req.method === "POST") {
      const m = await current(st);
      if (!m || !m.questions) return json({ error: "no-game" }, 409);
      const pid = body.pid, n = Number(body.n);
      if (!isPid(pid) || !(n >= 1 && n <= m.questions.length)) return json({ error: "bad" }, 400);
      if (m.status !== "running") return json({ error: "closed" }, 409);
      const sv = (await st.get(`g/${m.id}/sv/${pid}/${n}`, { type: "json" })) as { at: number } | null;
      if (!sv) return json({ error: "not-served" }, 409);
      const ms = now - sv.at;
      let t = cleanText(body.text, 4).toUpperCase();
      if (m.limit && ms > m.limit * 1000 + 1500) t = "";            // 超時算沒作答
      const r = await st.setJSON(`g/${m.id}/pa/${pid}/${n}`, { t, ms }, { onlyIfNew: true });
      return json({ ok: true, ms, already: !r.modified });
    }

    /* ---------- 主持人（需要 PIN） ---------- */
    if (path.startsWith("host/")) {
      const pin = Netlify.env.get("HOST_PIN");
      if (!pin || req.headers.get("x-host-pin") !== pin) return json({ error: "pin" }, 401);
      const action = path.slice(5);

      if (action === "check") return json({ ok: true });

      // 設定雲端備份：第一階段（名單、獎項）與第二階段（題目、秒數、名單）各存一個 key，只有主持人能讀寫
      if (action === "config" && req.method === "GET") {
        const [lottery, quiz] = await Promise.all([
          st.get("config/lottery", { type: "json" }), st.get("config/quiz", { type: "json" }),
        ]);
        return json({ ok: true, config: { lottery, quiz } });
      }
      if (action === "config" && req.method === "POST") {
        const section = body.section;
        if (section !== "lottery" && section !== "quiz") return json({ error: "bad" }, 400);
        if (JSON.stringify(body.data ?? {}).length > 300000) return json({ error: "too-big" }, 413);
        await st.setJSON(`config/${section}`, { data: body.data ?? {}, savedAt: now });
        return json({ ok: true, savedAt: now });
      }

      if (action === "create" && req.method === "POST") {
        const eligible = Array.isArray(body.eligible) ? body.eligible.filter(isPid).slice(0, 2000) : [];
        const salt = cleanText(body.salt, 64);
        if (!eligible.length || salt.length < 16) return json({ error: "bad" }, 400);
        const id = crypto.randomUUID().slice(0, 8);
        const m: Meta = {
          id, salt, eligible, title: cleanText(body.title, 60) || "尾牙搶答",
          status: "lobby", q: 0, total: Math.min(30, Math.max(1, Number(body.total) || 10)),
          qText: "", limit: 20, startAt: 0, scores: {}, keys: {}, createdAt: now,
        };
        await saveMeta(st, m);
        await st.setJSON("current", { id });
        return json({ ok: true, meta: m });
      }

      const m = await current(st);
      if (!m) return json({ error: "no-game" }, 409);

      if (action === "meta") return json({ meta: m, now });

      if (action === "players") {
        const rows = await listJSON(st, `g/${m.id}/p/`);
        return json({ players: rows.map((r) => ({ pid: r.key.split("/").pop(), mask: r.v.mask, at: r.v.at })) });
      }

      if (action === "open" && req.method === "POST") {
        const q = Number(body.q);
        if (!(q >= 1 && q <= m.total)) return json({ error: "bad" }, 400);
        m.q = q; m.qText = cleanText(body.qText, 200);
        m.qOpts = Array.isArray(body.qOpts) ? body.qOpts.slice(0, 4).map((s: unknown) => cleanText(s, 60)) : [];
        m.limit = Math.min(300, Math.max(0, Number(body.limit) || 0));
        m.startAt = now + 3000; // 3 秒預備
        m.status = "open"; delete m.scores[q]; delete m.closedAt;
        await saveMeta(st, m);
        return json({ ok: true, meta: m, now });
      }

      if (action === "close" && req.method === "POST") {
        if (m.status === "open") { m.status = "closed"; m.closedAt = now; await saveMeta(st, m); }
        return json({ ok: true, meta: m });
      }

      if (action === "answers") {
        const q = Number(url.searchParams.get("q")) || m.q;
        const [ans, ps] = await Promise.all([listJSON(st, `g/${m.id}/a/${q}/`), listJSON(st, `g/${m.id}/p/`)]);
        const mask: Record<string, string> = {};
        ps.forEach((r) => (mask[r.key.split("/").pop()!] = r.v.mask));
        return json({
          q, joined: ps.length,
          answers: ans.map((r) => { const pid = r.key.split("/").pop()!; return { pid, mask: mask[pid] || "", t: r.v.t, ms: r.v.ms }; })
            .sort((a, b) => a.ms - b.ms),
        });
      }

      if (action === "score" && req.method === "POST") {
        const q = Number(body.q);
        if (q !== m.q) return json({ error: "bad" }, 400);
        const correct: string[] = Array.isArray(body.correct) ? body.correct.filter(isPid) : [];
        const ans = await listJSON(st, `g/${m.id}/a/${q}/`);
        const map: Record<string, number> = {};
        for (const r of ans) { const pid = r.key.split("/").pop()!; if (correct.includes(pid)) map[pid] = r.v.ms; }
        m.scores[q] = map; m.keys[q] = cleanText(body.key, 60); m.status = "scored";
        await saveMeta(st, m);
        return json({ ok: true, meta: m });
      }

      if (action === "start" && req.method === "POST") {
        const qs = Array.isArray(body.questions) ? body.questions.slice(0, 30) : [];
        if (!qs.length) return json({ error: "bad" }, 400);
        m.questions = qs.map((x: any) => ({ q: cleanText(x?.q, 200), o: (Array.isArray(x?.o) ? x.o : []).slice(0, 4).map((s: unknown) => cleanText(s, 60)) }));
        m.total = m.questions.length; m.limit = Math.min(300, Math.max(0, Number(body.limit) || 0));
        m.startAt = now + 3000; m.status = "running"; m.scores = {}; m.keys = {};
        await saveMeta(st, m);
        return json({ ok: true, meta: m, now });
      }
      if (action === "progress") {
        const [{ blobs }, ps] = await Promise.all([st.list({ prefix: `g/${m.id}/pa/` }), listJSON(st, `g/${m.id}/p/`)]);
        const cnt: Record<string, number> = {};
        for (const b of blobs) { const pid = b.key.split("/")[3]; cnt[pid] = (cnt[pid] || 0) + 1; }
        return json({ total: m.total, players: ps.map((r) => { const pid = r.key.split("/").pop()!; return { pid, mask: r.v.mask, at: r.v.at, done: cnt[pid] || 0 }; }) });
      }
      if (action === "allanswers") {
        const rows = await listJSON(st, `g/${m.id}/pa/`);
        return json({ answers: rows.map((r) => { const s = r.key.split("/"); return { pid: s[3], q: Number(s[4]), t: r.v.t, ms: r.v.ms }; }) });
      }
      if (action === "scoreall" && req.method === "POST") {
        const scores: Record<string, Record<string, number>> = {};
        for (const [q, mp] of Object.entries(body.scores || {})) {
          scores[q] = {};
          for (const [pid, ms] of Object.entries(mp as Record<string, number>)) if (isPid(pid) && typeof ms === "number") scores[q][pid] = ms;
        }
        m.scores = scores; m.keys = body.keys && typeof body.keys === "object" ? body.keys : {}; m.status = "done";
        await saveMeta(st, m);
        return json({ ok: true, meta: m });
      }

      if (action === "finish" && req.method === "POST") {
        m.status = "done"; await saveMeta(st, m);
        return json({ ok: true, meta: m });
      }

      if (action === "reset" && req.method === "POST") {
        await st.delete("current");
        return json({ ok: true });
      }
    }

    return json({ error: "not-found" }, 404);
  } catch (e: any) {
    console.error(e);
    return json({ error: "server", detail: String(e?.message || e) }, 500);
  }
};

export const config: Config = { path: "/api/*" };
