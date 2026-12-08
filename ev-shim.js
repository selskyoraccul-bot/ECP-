(function () {
  function authHeaders() {
    var u = '', t = '';
    try { u = JSON.parse(localStorage.getItem('mis_s')) || ''; } catch (e) {}
    if (u) t = localStorage.getItem('mis_auth_' + u) || localStorage.getItem('mis_auth_' + String(u).toLowerCase()) || '';
    return u && t ? { 'x-ev-user': u, 'x-ev-token': t } : {};
  }
  async function api(url, opt) {
    opt = opt || {};
    var r = await fetch(url, { method: opt.method || 'GET', headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()), body: opt.body ? JSON.stringify(opt.body) : undefined });
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok) { var e = new Error(j.error || ('http ' + r.status)); e.code = j.error; throw e; }
    return j;
  }
  window.api = api;

  function watch(load, cb, err) {
    var last = null, dead = false, failed = false;
    async function tick() {
      if (dead) return;
      try {
        var j = await load(), s = JSON.stringify(j);
        if (s !== last) { last = s; cb(j); }
      } catch (e) { if (!failed && err) { failed = true; err(e); } }
      if (!dead) setTimeout(tick, 3000);
    }
    tick();
    return function () { dead = true; };
  }
  function snap(j) { return { docs: j.docs.map(function (d) { return { id: d.id, data: function () { return d.data; } }; }) }; }

  function doc(path) {
    var q = '/api/ev/db?op=get&path=' + encodeURIComponent(path);
    function wrap(j) { return { exists: !!j.doc, data: function () { return j.doc; } }; }
    return {
      get: async function () { return wrap(await api(q)); },
      set: function (data) { return api('/api/ev/db', { method: 'POST', body: { op: 'set', path: path, data: data } }); },
      delete: function () { return api('/api/ev/db', { method: 'POST', body: { op: 'delete', path: path } }); },
      acquire: async function () { return { acquired: true }; },
      onSnapshot: function (cb, err) { return watch(function () { return api(q); }, function (j) { cb(wrap(j)); }, err); }
    };
  }
  function col(path, where, order) {
    where = where || [];
    function load() { return api('/api/ev/db', { method: 'POST', body: { op: 'list', path: path, where: where, order: order } }); }
    return {
      where: function (f, op, v) { return col(path, where.concat([[f, op, v]]), order); },
      orderBy: function (f) { return col(path, where, f); },
      get: async function () { return snap(await load()); },
      add: async function (data) {
        var id = Array.from(crypto.getRandomValues(new Uint8Array(8))).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
        await api('/api/ev/db', { method: 'POST', body: { op: 'set', path: path + '/' + id, data: data } });
        return { id: id };
      },
      onSnapshot: function (cb, err) { return watch(load, function (j) { cb(snap(j)); }, err); }
    };
  }

  window.evApi = {
    use: async function (name) {
      if (name === 'db') return { doc: doc, collection: col };
      if (name === 'user') {
        var me = await api('/api/ev/me');
        var isMe = !!me.id, staff = me.role === 'worker' || me.role === 'admin';
        return {
          id: async function () { return me.id || null; },
          can: async function (p) { return p === 'data.write' ? isMe : false; },
          canEdit: async function () { return staff; },
          info: async function () { return isMe ? me : null; }
        };
      }
      return null;
    }
  };
})();
