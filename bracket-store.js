// Shared bracket on Firebase. Everyone can read brackets/<id>; only devices that proved the
// bracket's secret key (editors/<id>/<uid>) may write it. The key itself lives under keys/<id>,
// which nobody can read; the rules compare against it.
// brackets/<id>/live keeps each team name (n/s<slot>) and each match score (s/m<match>) as its own
// child, so editors changing different matches at the same time never overwrite each other.
// Older brackets kept the whole state as one JSON string in brackets/<id>/state; the first edit
// copies them over to live.
window.GMBracket = (() => {
  const LAST = 'gm-bracket-last';
  let db = null, auth = null;
  const migrated = new Set();

  function encode(state) {
    const live = { f: state?.format === 7 ? 7 : 8, u: firebase.database.ServerValue.TIMESTAMP };
    const n = {}, s = {};
    (state?.names ?? []).forEach((name, slot) => { if (name) n['s' + slot] = name; });
    for (const [match, score] of Object.entries(state?.scores ?? {})) {
      if (score?.values?.some(Boolean)) s['m' + match] = JSON.stringify(score);
    }
    if (Object.keys(n).length) live.n = n;
    if (Object.keys(s).length) live.s = s;
    if (Array.isArray(state?.draw2)) live.d = JSON.stringify(state.draw2);
    return live;
  }

  function decode(live) {
    const names = Array.from({ length: 8 }, (_, slot) => live.n?.['s' + slot] ?? '');
    const scores = {};
    for (const [key, json] of Object.entries(live.s ?? {})) {
      try { scores[key.slice(1)] = JSON.parse(json); } catch (e) {}
    }
    let draw2 = null;
    try { draw2 = live.d ? JSON.parse(live.d) : null; } catch (e) {}
    return { format: live.f === 7 ? 7 : 8, names, scores, draw2 };
  }

  function fromSnapshot(bracket) {
    if (bracket?.live) return decode(bracket.live);
    if (bracket?.state?.json) {
      try { return JSON.parse(bracket.state.json); } catch (e) {}
    }
    return null;
  }

  function randomString(len) {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    const buf = new Uint32Array(len);
    crypto.getRandomValues(buf);
    return Array.from(buf, n => chars[n % chars.length]).join('');
  }

  function init() {
    const cfg = window.FIREBASE_CONFIG;
    if (!cfg || !window.firebase?.auth) return false;
    if (db) return true;
    if (!firebase.apps.length) firebase.initializeApp(cfg);
    db = firebase.database();
    auth = firebase.auth();
    if (cfg.emulatorHost) {
      const [host, port] = cfg.emulatorHost.split(':');
      try { db.useEmulator(host, +port); } catch (e) {}
    }
    if (cfg.authEmulator) auth.useEmulator(cfg.authEmulator);
    return true;
  }

  async function uid() {
    if (auth.currentUser) return auth.currentUser.uid;
    const existing = await new Promise(resolve => {
      const off = auth.onAuthStateChanged(user => { off(); resolve(user); });
    });
    if (existing) return existing.uid;
    return (await auth.signInAnonymously()).user.uid;
  }

  function keyFor(id) {
    try { return localStorage.getItem('gm-bracket-key-' + id); } catch (e) { return null; }
  }

  function remember(id, key) {
    try {
      localStorage.setItem('gm-bracket-key-' + id, key);
      localStorage.setItem(LAST, id);
    } catch (e) {}
  }

  async function claim(id, key) {
    const me = await uid();
    await db.ref(`editors/${id}/${me}`).set(key);
    remember(id, key);
  }

  return {
    init,
    keyFor,
    last() {
      try { return localStorage.getItem(LAST); } catch (e) { return null; }
    },
    async create(state) {
      const me = await uid();
      for (let attempt = 0; attempt < 5; attempt++) {
        const id = randomString(8), key = randomString(24);
        try {
          await db.ref(`keys/${id}`).set(key);
        } catch (e) {
          if (e.code === 'PERMISSION_DENIED') continue;
          throw e;
        }
        await db.ref(`editors/${id}/${me}`).set(key);
        remember(id, key);
        await this.save(id, state);
        return id;
      }
      throw new Error('create failed');
    },
    claim,
    // Replaces the whole bracket: a new set of teams, or a format change that clears the scores.
    async save(id, state) {
      await db.ref(`brackets/${id}/live`).set(encode(state));
      migrated.add(id);
    },
    // Writes only what changed: part.names {slot: name}, part.scores {match: score or null}, part.draw2.
    async patch(id, part) {
      if (!migrated.has(id)) {
        const bracket = (await db.ref(`brackets/${id}`).once('value')).val();
        if (!bracket?.live && bracket?.state) await this.save(id, fromSnapshot(bracket));
        migrated.add(id);
      }
      const updates = { u: firebase.database.ServerValue.TIMESTAMP };
      for (const [slot, name] of Object.entries(part.names ?? {})) updates['n/s' + slot] = name || null;
      for (const [match, score] of Object.entries(part.scores ?? {})) {
        updates['s/m' + match] = score?.values?.some(Boolean) ? JSON.stringify(score) : null;
      }
      if ('draw2' in part) updates.d = Array.isArray(part.draw2) ? JSON.stringify(part.draw2) : null;
      await db.ref(`brackets/${id}/live`).update(updates);
    },
    async read(id) {
      return fromSnapshot((await db.ref(`brackets/${id}`).once('value')).val());
    },
    watch(id, cb) {
      db.ref(`brackets/${id}`).on('value', s => {
        const bracket = s.val();
        if (bracket?.live) migrated.add(id);
        cb(fromSnapshot(bracket));
      }, () => cb(undefined));
    },
    link(id, key) {
      const url = new URL('bracket.html', location.href);
      url.search = '?b=' + id + (key ? '&k=' + key : '');
      return url.href;
    }
  };
})();
