/* SQL Dump Viewbench - client. Vanilla JS, no build step, no CDN. */
(function () {
  "use strict";

  var state = {
    files: [],         // dumps stored on the server
    local: [],         // files opened from this machine, never uploaded
    source: null,      // ServerSource or LocalSource
    file: null,
    schema: null,
    table: null,
    page: 1,
    pageSize: 50,
    query: "",
    view: "tables",
    pane: "welcome",
    scanning: false,
    booting: true,
  };

  var $ = function (id) { return document.getElementById(id); };
  var Motion = window.Motion;

  function icon(name) {
    return '<svg class="ico" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
  }

  var SPINNER = '<span class="spinner" role="img" aria-label="Loading"></span>';

  // ---------------------------------------------------------------- helpers

  function esc(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function num(value) { return Number(value).toLocaleString(); }

  function count(value, noun) { return num(value) + " " + noun + (Number(value) === 1 ? "" : "s"); }

  function bytes(size) {
    var units = ["B", "KB", "MB", "GB"];
    var i = 0;
    while (size >= 1024 && i < units.length - 1) { size /= 1024; i++; }
    return (i === 0 ? size : size.toFixed(1)) + " " + units[i];
  }

  function debounce(fn, wait) {
    var timer;
    return function () {
      var args = arguments;
      clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(null, args); }, wait);
    };
  }

  function toast(message, kind) {
    var el = document.createElement("div");
    el.className = "toast " + (kind || "");
    el.textContent = message;
    $("toasts").appendChild(el);
    setTimeout(function () { el.classList.add("out"); }, 3600);
    setTimeout(function () { el.remove(); }, 3900);
  }

  var pending = 0;
  function progress(active) {
    var bar = $("progress");
    pending += active ? 1 : -1;
    if (pending > 0) {
      bar.classList.remove("done");
      bar.style.width = "70%";
    } else {
      pending = 0;
      bar.style.width = "100%";
      bar.classList.add("done");
      setTimeout(function () { bar.style.width = "0"; }, 300);
    }
  }

  async function api(path, options) {
    progress(true);
    try {
      var response = await fetch(path, options);
      var body = null;
      try { body = await response.json(); } catch (e) { /* empty body */ }
      if (!response.ok) {
        throw new Error((body && body.detail) || response.statusText || "Request failed");
      }
      return body;
    } finally {
      progress(false);
    }
  }

  // ---------------------------------------------------------------- routing

  function writeHash() {
    var hash = state.file ? "#/" + encodeURIComponent(state.file) : "";
    if (state.file && state.table) hash += "/" + encodeURIComponent(state.table);
    else if (state.file && state.view === "diagram") hash += "/~diagram";
    if (location.hash !== hash) history.replaceState(null, "", hash || location.pathname);
  }

  function readHash() {
    var parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
    try {
      parts = parts.map(decodeURIComponent);
    } catch (error) {                             // a damaged link opens nothing
      parts = [];
    }
    return { file: parts[0] || null, table: parts[1] || null };
  }

  // ---------------------------------------------------------------- panes

  // Position along the navigation path; decides which way a pane change moves.
  var DEPTH = { welcome: 0, tables: 1, diagram: 1, data: 2, structure: 2 };

  function showPane(name) {
    if (name === "data" || name === "structure") {
      Motion.select($("table-tabs"), $(name === "data" ? "btn-back-data" : "btn-structure"));
    }
    var previous = state.pane;
    if (previous === name) return;
    state.pane = name;
    document.body.dataset.pane = name;
    Motion.swap($("pane-" + previous), $("pane-" + name), Math.sign(DEPTH[name] - DEPTH[previous]));
  }

  function setView(view) {
    state.view = view;
    state.table = null;
    showPane(view);
    renderCrumbs();
    Motion.select($("tabs"), document.querySelector('.tab[data-view="' + view + '"]'));
    if (view === "diagram") erd.render();
    writeHash();
  }

  // The headline, plus the controls that depend on what is open.
  function renderCrumbs() {
    var title = state.table || state.file || "";
    Motion.changeTitle($("crumbs"), title);
    $("crumbs").title = title;
    $("back-label").textContent = state.view === "diagram" ? "Diagram" : "All tables";
    $("btn-back").hidden = !state.table;
    $("tabs").hidden = !state.file || !!state.table;
    $("table-tabs").hidden = !state.table;
    renderStats();
  }

  function tableEntry(name) {
    return ((state.schema && state.schema.tables) || []).filter(function (table) {
      return table.name === name;
    })[0];
  }

  function rowSpec(rows, dataBytes) {
    // Rows are only claimed once they have been counted; until then show the
    // data size, which is known from the index pass.
    return rows !== null && rows !== undefined
      ? { value: rows, label: rows === 1 ? "Row" : "Rows" }
      : { value: null, text: dataBytes ? bytes(dataBytes) : "\u2013", label: "Row data" };
  }

  function specs() {
    var schema = state.schema;
    if (!schema) return [];
    function plural(value, noun) { return { value: value, label: value === 1 ? noun : noun + "s" }; }

    if (state.table) {
      var table = tableEntry(state.table);
      if (!table) return [];
      var incoming = (schema.relations || []).filter(function (relation) {
        return relation.to_table.toLowerCase() === table.name.toLowerCase();
      }).length;
      return [rowSpec(table.row_count, table.data_bytes), plural(table.column_count, "Column"),
        { value: table.foreign_keys.length, label: "Links out" }, { value: incoming, label: "Links in" }];
    }

    var tables = schema.tables || [];
    var uncounted = tables.some(function (table) {
      return table.row_count === null || table.row_count === undefined;
    });
    var dataBytes = tables.reduce(function (sum, table) { return sum + (table.data_bytes || 0); }, 0);
    return [plural(schema.table_count, "Table"),
      rowSpec(uncounted ? null : schema.row_count, dataBytes),
      plural(schema.relations.length, "Relation")];
  }

  // `count` runs the figures up from zero, once, when a dump has just been read.
  function renderStats(countUp) {
    var list = specs();
    $("stats").innerHTML = list.map(function (spec) {
      return "<div><dt>" + spec.label + "</dt><dd>" +
        (spec.value === null ? spec.text : num(spec.value)) + "</dd></div>";
    }).join("");
    if (!countUp) return;
    Array.prototype.forEach.call($("stats").querySelectorAll("dd"), function (el, index) {
      if (list[index].value) Motion.countUp(el, list[index].value, num);
    });
  }

  // ---------------------------------------------------------------- files

  function matches(name, filter) {
    return !filter || name.toLowerCase().indexOf(filter) !== -1;
  }

  var seenFiles = {};    // rows already on screen, so only new ones animate in

  function fileRow(name, size, kind, active, extra) {
    var key = kind + ":" + name;
    var fresh = !seenFiles[key];
    seenFiles[key] = true;
    var verb = kind === "server" ? "Delete" : "Close";
    return '<div class="file' + (active ? " active" : "") + (fresh ? " is-new" : "") +
      '" data-kind="' + kind + '" data-name="' + esc(name) + '">' +
      '<button class="file-body" type="button"' + (active ? ' aria-current="true"' : "") + ">" + 
      '<span class="file-text"><span class="file-name" title="' + esc(name) + '">' + esc(name) + "</span>" +
      '<span class="file-meta">' + bytes(size) + (extra ? ", " + extra : "") + "</span></span></button>" +
      '<button class="file-del" type="button" data-' + (kind === "server" ? "del" : "close") + '="' + esc(name) +
      '" title="' + verb + '" aria-label="' + verb + " " + esc(name) + '">' + icon("close") + "</button></div>";
  }

  function renderFiles() {
    var filter = $("file-filter").value.trim().toLowerCase();
    var list = $("file-list");
    var html = "";

    var local = state.local.filter(function (entry) { return matches(entry.name, filter); });
    if (local.length) {
      html += '<div class="group-label">On this machine</div>';
      html += local.map(function (entry) {
        var active = state.source && state.source.kind === "local" && state.file === entry.name;
        return fileRow(entry.name, entry.size, "local", active,
          entry.scanned ? "" : "indexing");
      }).join("");
    }

    var server = state.files.filter(function (file) { return matches(file.name, filter); });
    if (server.length) {
      html += '<div class="group-label">On the server</div>';
      html += server.map(function (file) {
        var active = state.source && state.source.kind === "server" && state.file === file.name;
        return fileRow(file.name, file.size, "server", active, "");
      }).join("");
    }

    if (!html) {
      html = '<div class="loading">' +
        (state.files.length || state.local.length ? "No match." : "No dumps yet.") + "</div>";
    }
    list.innerHTML = html;
  }

  async function loadFiles() {
    try {
      state.files = await api("/api/files");
      renderFiles();
    } catch (error) {
      toast("Could not list files: " + error.message, "error");
    }
  }

  async function upload(file) {
    if (!file) return;
    var form = new FormData();
    form.append("file", file);
    try {
      var saved = await api("/api/files/upload", { method: "POST", body: form });
      toast(saved.name + " uploaded", "success");
      await loadFiles();
      selectFile(saved.name);
    } catch (error) {
      toast("Upload failed: " + error.message, "error");
    }
  }

  async function remove(name, row) {
    var sure = await Motion.confirm({
      title: "Delete “" + name + "”?",
      message: "The copy on the server is removed. This can’t be undone.",
      action: "Delete",
    });
    if (!sure) return;
    try {
      await api("/api/files/" + encodeURIComponent(name), { method: "DELETE" });
      if (state.source && state.source.kind === "server" && state.file === name) clearView();
      Motion.collapse(row, function () {
        delete seenFiles["server:" + name];
        loadFiles();
      });
      toast(name + " deleted", "success");
    } catch (error) {
      toast("Delete failed: " + error.message, "error");
    }
  }

  // ---------------------------------------------------------------- schema

  function setScanProgress(schema) {
    var bar = $("scan");
    if (!schema || !schema.partial) {
      bar.hidden = true;
      state.scanning = false;
      return;
    }
    state.scanning = true;
    bar.hidden = false;
    var percent = schema.total ? Math.min(100, (schema.scanned / schema.total) * 100) : 0;
    $("scan-fill").style.width = percent.toFixed(1) + "%";
    $("scan-text").textContent = "Indexing " + percent.toFixed(0) + "% · " +
      schema.table_count + " tables found · " + bytes(schema.scanned) + " of " + bytes(schema.total);
  }

  // Applies a schema snapshot, which for a local file arrives repeatedly as the
  // scan discovers more tables.
  function applySchema(schema) {
    state.schema = schema;
    setScanProgress(schema);
    renderStats(state.fresh && !schema.partial);
    renderTables();
    if (state.view === "diagram") erd.rerender();
  }

  async function openSource(source, keepView) {
    if (state.source && state.source !== source) state.source.close();
    state.source = source;
    state.file = source.name;
    state.table = null;
    state.schema = null;
    state.query = "";
    state.fresh = true;
    Motion.dismissSidebar();
    renderFiles();
    $("table-count").textContent = "";
    $("table-rows").innerHTML = '<tr><td colspan="5" class="loading">' + SPINNER + "</td></tr>";
    if (keepView) renderCrumbs();
    else setView("tables");

    try {
      var schema = await source.schema();
    } catch (error) {
      toast("Could not read dump: " + error.message, "error");
      if (state.source !== source) return;
      $("table-rows").innerHTML = '<tr><td colspan="5" class="loading">This file could not be parsed.</td></tr>';
      return;
    }
    if (state.source !== source) return;          // another file was opened
    state.local.forEach(function (entry) {
      if (entry.name === source.name) entry.scanned = true;
    });
    applySchema(schema);
    erd.reset();
    if (state.view === "diagram") erd.render();
    renderFiles();
  }

  function selectFile(name, keepView) {
    return openSource(new window.Sources.ServerSource(name), keepView);
  }

  function clearView() {
    if (state.source) state.source.close();
    state.source = null;
    state.file = null;
    state.schema = null;
    state.table = null;
    $("scan").hidden = true;
    showPane("welcome");
    renderCrumbs();
    writeHash();
  }

  function closeLocal(name, row) {
    state.local = state.local.filter(function (entry) { return entry.name !== name; });
    if (state.source && state.source.kind === "local" && state.file === name) clearView();
    delete seenFiles["local:" + name];
    Motion.collapse(row, renderFiles);
  }

  function openLocalFile(file) {
    var existing = null;
    state.local.forEach(function (entry) {
      if (entry.name === file.name && entry.size === file.size) existing = entry;
    });
    if (!existing) {
      existing = { name: file.name, size: file.size, file: file, scanned: false };
      state.local.push(existing);
    } else {
      existing.file = file;
      existing.scanned = false;
    }

    var source = new window.Sources.LocalSource(file, {
      onProgress: function (schema) {
        if (state.source === source) applySchema(schema);
      },
      onIndexProgress: function (message) {
        if (state.source === source && state.table === message.table) {
          $("row-summary").textContent = "counting… " + num(message.rows) + " rows so far";
        }
      },
      onSearchProgress: function (message) {
        if (state.source === source) {
          $("row-summary").textContent = "searching " +
            ((message.scanned / message.total) * 100).toFixed(0) + "% · " +
            num(message.found) + " found";
        }
      },
      onError: function (text) { toast("Worker error: " + text, "error"); },
    });
    return openSource(source);
  }

  /* A local dump has no row count until that table has been indexed, so show
   * the data size instead of a number the app has not actually counted. */
  function rowCountLabel(table) {
    if (table.row_count !== null && table.row_count !== undefined) return num(table.row_count);
    if (table.data_bytes) {
      return '<span title="Not counted yet" class="dim-text">' + bytes(table.data_bytes) + "</span>";
    }
    return '<span class="dim-text">&ndash;</span>';
  }

  function renderTables() {
    var schema = state.schema;
    if (!schema) return;
    var filter = $("table-filter").value.trim().toLowerCase();
    var tables = schema.tables.filter(function (table) {
      return !filter || table.name.toLowerCase().indexOf(filter) !== -1;
    });

    $("table-count").textContent = filter
      ? tables.length + " of " + schema.tables.length + " tables" : "";

    if (!tables.length) {
      $("table-rows").innerHTML = '<tr><td colspan="5" class="loading">' +
        (schema.tables.length ? "No table matches."
          : schema.partial ? SPINNER : "No CREATE TABLE statements found.") +
        "</td></tr>";
      return;
    }

    // Rows cascade in once per dump, not on every filter keystroke or scan tick.
    var body = $("table-rows");
    var cascade = state.fresh && !schema.partial;
    if (cascade) state.fresh = false;
    body.classList.toggle("enter", cascade);
    if (cascade) setTimeout(function () { body.classList.remove("enter"); }, 1200);

    body.innerHTML = tables.map(function (table, index) {
      var fields = table.columns.map(function (column) { return column.name; });
      var targets = table.foreign_keys.map(function (fk) { return fk.ref_table; })
        .filter(function (name, at, all) { return all.indexOf(name) === at; });
      return '<tr data-table="' + esc(table.name) + '" style="--i:' + Math.min(index, 24) + '">' +
        '<td><button class="tname" type="button">' + esc(table.name) + "</button></td>" +
        '<td class="fields"><span class="n">' + num(table.column_count) + '</span><span class="list">' +
        esc(fields.slice(0, 12).join(", ")) + (fields.length > 12 ? "\u2026" : "") + "</span></td>" +
        '<td class="targets">' + (targets.length ? esc(targets.join(", ")) : "&ndash;") + "</td>" +
        '<td class="num">' + rowCountLabel(table) + "</td>" +
        '<td class="go">' + icon("forward") + "</td>" +
        "</tr>";
    }).join("");
  }

  // ---------------------------------------------------------------- rows

  function cell(value) {
    if (value === null || value === undefined) return '<td><span class="null">NULL</span></td>';
    if (typeof value === "number" || typeof value === "boolean") return "<td>" + value + "</td>";
    var text = String(value);
    var clipped = text.length > 240 ? text.slice(0, 240) + "\u2026" : text;
    return '<td title="' + esc(text.slice(0, 600)) + '">' + esc(clipped) + "</td>";
  }

  // Clears the previous table, so its rows never slide in under the new title.
  function blankGrid(content) {
    state.current = null;
    $("grid-head").innerHTML = "";
    $("grid-body").innerHTML = '<tr><td class="loading">' + content + "</td></tr>";
    $("row-summary").textContent = "";
    $("page-label").textContent = "";
    ["page-first", "page-prev", "page-next", "page-last", "btn-structure"].forEach(function (id) {
      $(id).disabled = true;
    });
  }

  /* With `quiet` the rows are refreshed behind whatever pane is on screen. */
  async function openTable(name, page, quiet) {
    var source = state.source;
    if (!source) return;
    if (state.table !== name) blankGrid(SPINNER);
    state.table = name;
    state.page = page || 1;
    if (!quiet) showPane("data");
    renderCrumbs();
    writeHash();

    // Replies can arrive out of order; only the latest request may draw.
    var request = state.request = (state.request || 0) + 1;
    function outdated() {
      return state.request !== request || state.table !== name || state.source !== source;
    }

    var data;
    progress(true);
    try {
      data = await source.rows(name, state.page, state.pageSize, state.query);
    } catch (error) {
      if (outdated()) return;
      toast("Could not read table: " + error.message, "error");
      if (!state.current) blankGrid("This table could not be read.");
      return;
    } finally {
      progress(false);
    }
    if (outdated()) return;
    state.current = data;
    renderGrid(data);
    $("btn-structure").disabled = false;
    if (!quiet) Motion.fadeIn($("grid-body"));
    countInBackground(source, name);
  }

  /* A local table has no exact row count until its own data has been walked.
   * That runs once per table, in the worker, while the first page is on screen. */
  function countInBackground(source, name) {
    if (source.kind !== "local") return;
    var table = null;
    (state.schema.tables || []).forEach(function (entry) {
      if (entry.name === name) table = entry;
    });
    if (!table || table.row_count !== null || table.counting) return;
    table.counting = true;

    source.index(name).then(function (result) {
      table.counting = false;
      if (!result) return;
      table.row_count = result.row_count;
      table.indexed = true;
      renderTables();
      renderStats();
      if (state.table === name && state.source === source && !state.query) {
        openTable(name, state.page, true);      // redraw with exact totals
      }
    }).catch(function () { table.counting = false; });
  }

  function renderGrid(data) {
    var meta = {};
    data.column_meta.forEach(function (column) { meta[column.name] = column; });
    var fkColumns = {};
    data.foreign_keys.forEach(function (fk) {
      fk.columns.forEach(function (column) { fkColumns[column] = fk; });
    });

    $("grid-head").innerHTML = "<tr><th class=\"rownum\">#</th>" + data.columns.map(function (name) {
      var column = meta[name] || {};
      var mark = column.is_pk ? '<span class="key pk">PK</span>' :
        (fkColumns[name] ? '<span class="key fk">FK</span>' : "");
      var type = column.type ? '<span class="type">' + esc(column.type) + "</span>" : "";
      var title = [column.type, column.nullable === false ? "NOT NULL" : "",
      fkColumns[name] ? "-> " + fkColumns[name].ref_table : ""].filter(Boolean).join(" ");
      return '<th title="' + esc(title) + '">' + esc(name) + mark + type + "</th>";
    }).join("") + "</tr>";

    var offset = (data.page - 1) * data.page_size;
    if (!data.rows.length) {
      $("grid-body").innerHTML = '<tr><td class="loading" colspan="' +
        (data.columns.length + 1) + '">' +
        (data.filtered ? "No row matches this search." : "This table has no INSERT data in the dump.") +
        "</td></tr>";
    } else {
      $("grid-body").innerHTML = data.rows.map(function (row, index) {
        return '<tr><td class="rownum">' + (offset + index + 1) + "</td>" +
          row.map(cell).join("") + "</tr>";
      }).join("");
    }

    var first = data.rows.length ? offset + 1 : 0;
    var last = offset + data.rows.length;
    var summary;
    if (data.total_rows !== null && data.total_rows !== undefined) {
      summary = first + "–" + last + " of " + num(data.total_rows) +
        (data.capped ? "+" : "") + (data.filtered ? " matched" : " rows");
    } else if (state.scanning) {
      // Mid-scan an estimate only covers the bytes seen so far, so don't quote one.
      summary = first + "–" + last + " · indexing…";
    } else if (data.estimated_rows) {
      summary = first + "–" + last + " of ~" + num(data.estimated_rows) + " rows · counting…";
    } else {
      summary = first + "–" + last;
    }
    $("row-summary").textContent = summary;

    $("page-label").textContent = "Page " + num(data.page) +
      (data.total_pages ? " of " + num(data.total_pages) : "");
    $("page-first").disabled = $("page-prev").disabled = data.page <= 1;
    $("page-next").disabled = !data.has_more;
    $("page-last").disabled = !data.total_pages || data.page >= data.total_pages;
    $("grid-wrap").scrollTop = 0;
  }

  function renderStructure() {
    var data = state.current;
    if (!data) return;
    var referencedBy = (state.schema.relations || []).filter(function (relation) {
      return relation.to_table.toLowerCase() === data.table.toLowerCase();
    });

    var columns = '<section class="group"><h2>Columns</h2><div class="card"><table class="table-list"><thead><tr>' +
      "<th>Name</th><th>Type</th><th>Null</th><th>Default</th><th>Key</th></tr></thead><tbody>" +
      data.column_meta.map(function (column) {
        var key = column.is_pk ? '<span class="key pk">PK</span>' :
          (column.is_unique ? '<span class="key">Unique</span>' : "");
        return "<tr><td>" + esc(column.name) + "</td>" +
          '<td class="mono quiet">' + esc(column.type) + "</td>" +
          '<td class="quiet">' + (column.nullable ? "Yes" : "No") + "</td>" +
          '<td class="mono quiet">' +
          (column.default === null ? "&mdash;" : esc(column.default)) + "</td>" +
          "<td>" + (key || "") + (column.auto_increment ? '<span class="key">Auto</span>' : "") + "</td></tr>";
      }).join("") + "</tbody></table></div></section>";

    function relationRows(list, outgoing) {
      if (!list.length) return '<div class="rel-row dim-text">None</div>';
      return list.map(function (relation) {
        var target = outgoing ? relation.ref_table : relation.from_table;
        var cols = outgoing ? relation.columns : relation.columns;
        return '<div class="rel-row"><span>' + esc(cols.join(", ")) + "</span>" +
          '<span class="arrow">' + (outgoing ? "&rarr;" : "&larr;") + "</span>" +
          '<button class="link" type="button" data-goto="' + esc(target) + '">' + esc(target) + "</button>" +
          (outgoing && relation.ref_columns.length
            ? '<span class="dim-text">(' + esc(relation.ref_columns.join(", ")) + ")</span>"
            : "") + "</div>";
      }).join("");
    }

    $("struct").innerHTML = columns +
      '<section class="group"><h2>References</h2><div class="card">' +
      relationRows(data.foreign_keys, true) + "</div></section>" +
      '<section class="group"><h2>Referenced by</h2><div class="card">' +
      relationRows(referencedBy, false) + "</div></section>";
  }

  // ---------------------------------------------------------------- diagram

  var erd = (function () {
    var svg, root, edgeLayer, nodeLayer;
    var nodes = [], edges = [], byName = {};
    var scale = 1, tx = 0, ty = 0;
    var dirty = true;
    var entering = true;       // play the entrance on the next render
    var ROW_HEIGHT = 17, HEAD_HEIGHT = 30, PAD = 10, MAX_COLUMNS = 14;

    function init() {
      svg = $("erd");
      root = document.createElementNS("http://www.w3.org/2000/svg", "g");
      edgeLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
      nodeLayer = document.createElementNS("http://www.w3.org/2000/svg", "g");
      root.appendChild(edgeLayer);
      root.appendChild(nodeLayer);
      svg.appendChild(root);
      bindInteractions();
    }

    function reset() {
      dirty = true;
      entering = true;
      // Large schemas are unreadable with every column drawn, so start compact.
      if (state.schema) $("erd-columns").checked = state.schema.tables.length <= 40;
    }

    function measure(table, showColumns) {
      var visible = showColumns ? Math.min(table.columns.length, MAX_COLUMNS) : 0;
      var longest = table.name.length + 4;
      for (var i = 0; i < visible; i++) {
        var column = table.columns[i];
        longest = Math.max(longest, column.name.length + column.type.length + 3);
      }
      var extra = showColumns && table.columns.length > MAX_COLUMNS ? 1 : 0;
      return {
        w: Math.max(150, Math.min(300, longest * 6.6 + 24)),
        h: HEAD_HEIGHT + (visible + extra) * ROW_HEIGHT + (visible || extra ? 8 : 4),
        visible: visible,
        extra: extra,
      };
    }

    function layout(tables, relations, showColumns) {
      nodes = [];
      byName = {};
      tables.forEach(function (table) {
        var size = measure(table, showColumns);
        var node = {
          name: table.name,
          key: table.name.toLowerCase(),
          table: table,
          w: size.w,
          h: size.h,
          visible: size.visible,
          extra: size.extra,
          x: 0,
          y: 0,
          links: [],
        };
        nodes.push(node);
        byName[node.key] = node;
      });

      edges = [];
      relations.forEach(function (relation) {
        var from = byName[relation.from_table.toLowerCase()];
        var to = byName[relation.to_table.toLowerCase()];
        if (!from || !to) return;
        var edge = { from: from, to: to, relation: relation };
        edges.push(edge);
        from.links.push(edge);
        if (to !== from) to.links.push(edge);
      });

      placeNodes();
    }

    var GAP_X = 90, GAP_Y = 26, BAND_GAP = 70, ASPECT = 1.7;

    // Split a connected group into BFS depth levels, wrapping tall levels into
    // extra columns so a hub table does not produce one endless vertical strip.
    function layoutGroup(members, perColumn) {
      var root = members.reduce(function (best, node) {
        return node.links.length > best.links.length ? node : best;
      }, members[0]);

      var levels = [];
      var visited = {};
      var queue = [{ node: root, depth: 0 }];
      visited[root.key] = true;
      while (queue.length) {
        var item = queue.shift();
        (levels[item.depth] = levels[item.depth] || []).push(item.node);
        item.node.links.forEach(function (edge) {
          var next = edge.from === item.node ? edge.to : edge.from;
          if (visited[next.key]) return;
          visited[next.key] = true;
          queue.push({ node: next, depth: item.depth + 1 });
        });
      }

      var columns = [];
      levels.forEach(function (level) {
        for (var i = 0; i < level.length; i += perColumn) {
          columns.push(level.slice(i, i + perColumn));
        }
      });

      var heights = columns.map(function (column) {
        return column.reduce(function (sum, node) { return sum + node.h + GAP_Y; }, -GAP_Y);
      });
      var tallest = Math.max.apply(null, heights);

      var x = 0;
      columns.forEach(function (column, index) {
        var width = Math.max.apply(null, column.map(function (node) { return node.w; }));
        var y = (tallest - heights[index]) / 2;
        column.forEach(function (node) {
          node.x = x + (width - node.w) / 2;
          node.y = y;
          y += node.h + GAP_Y;
        });
        x += width + GAP_X;
      });

      return { members: members, w: Math.max(0, x - GAP_X), h: tallest };
    }

    function placeNodes() {
      if (!nodes.length) return;

      var groups = [];
      var seen = {};
      nodes.forEach(function (start) {
        if (seen[start.key]) return;
        var members = [];
        var stack = [start];
        seen[start.key] = true;
        while (stack.length) {
          var node = stack.pop();
          members.push(node);
          node.links.forEach(function (edge) {
            var next = edge.from === node ? edge.to : edge.from;
            if (seen[next.key]) return;
            seen[next.key] = true;
            stack.push(next);
          });
        }
        groups.push(members);
      });

      var avgW = 0, avgH = 0;
      nodes.forEach(function (node) { avgW += node.w + GAP_X; avgH += node.h + GAP_Y; });
      avgW /= nodes.length;
      avgH /= nodes.length;
      var perColumn = Math.max(3, Math.round(Math.sqrt(nodes.length * avgW / (ASPECT * avgH))));

      var boxes = groups.map(function (members) { return layoutGroup(members, perColumn); });
      boxes.sort(function (a, b) { return b.h - a.h || b.w - a.w; });

      // Shelf-pack the groups so the whole diagram keeps a screen-like shape.
      var area = boxes.reduce(function (sum, box) { return sum + (box.w + BAND_GAP) * (box.h + BAND_GAP); }, 0);
      var widest = Math.max.apply(null, boxes.map(function (box) { return box.w; }));
      var shelfWidth = Math.max(widest, Math.sqrt(area * ASPECT));

      var x = 0, y = 0, shelfHeight = 0;
      boxes.forEach(function (box) {
        if (x > 0 && x + box.w > shelfWidth) {
          x = 0;
          y += shelfHeight + BAND_GAP;
          shelfHeight = 0;
        }
        var dx = x, dy = y;
        box.members.forEach(function (node) { node.x += dx; node.y += dy; });
        x += box.w + BAND_GAP;
        shelfHeight = Math.max(shelfHeight, box.h);
      });
    }

    function nodeMarkup(node, index) {
      var table = node.table;
      var size = 'width="' + node.w + '" height="' + node.h + '" rx="4"';
      var parts = ['<rect class="body" ' + size + "></rect>",
        '<path class="rule" d="M0 ' + HEAD_HEIGHT + "H" + node.w + '"></path>'];
      parts.push('<text class="title-text" x="11" y="20">' + esc(table.name) + "</text>");
      // A local dump has no row count until the table has been walked.
      if (table.row_count !== null && table.row_count !== undefined) {
        parts.push('<text class="count" x="' + (node.w - 11) + '" y="20" text-anchor="end">' +
          num(table.row_count) + "</text>");
      }

      var fkColumns = {};
      table.foreign_keys.forEach(function (fk) {
        fk.columns.forEach(function (column) { fkColumns[column] = true; });
      });

      for (var i = 0; i < node.visible; i++) {
        var column = table.columns[i];
        var cls = column.is_pk ? " pk" : (fkColumns[column.name] ? " fk" : "");
        var y = HEAD_HEIGHT + 14 + i * ROW_HEIGHT;
        parts.push('<text class="col' + cls + '" x="11" y="' + y + '">' +
          esc(column.name) + "</text>");
        parts.push('<text class="kind" x="' + (node.w - 11) + '" y="' + y +
          '" text-anchor="end">' + esc(column.type) + "</text>");
      }
      if (node.extra) {
        parts.push('<text class="count" x="11" y="' +
          (HEAD_HEIGHT + 14 + node.visible * ROW_HEIGHT) + '">+' +
          (table.columns.length - node.visible) + " more</text>");
      }
      return '<g class="erd-node" data-name="' + esc(table.name) + '" transform="translate(' +
        node.x + "," + node.y + ')"><g class="erd-card" style="--i:' + Math.min(index, 20) + '">' +
        parts.join("") + "</g></g>";
    }

    function edgePath(edge) {
      var a = edge.from, b = edge.to;
      if (a === b) {  // self reference, e.g. categories.parent_id -> categories.id
        var sx = a.x + a.w;
        var top = a.y + HEAD_HEIGHT / 2;
        var bottom = a.y + Math.min(a.h - 8, HEAD_HEIGHT + 22);
        return "M" + sx + " " + bottom + "C" + (sx + 46) + " " + bottom + " " +
          (sx + 46) + " " + top + " " + sx + " " + top;
      }
      var ax, bx, dir, side = 0;
      if (b.x > a.x + a.w) { ax = a.x + a.w; bx = b.x; dir = 1; }
      else if (a.x > b.x + b.w) { ax = a.x; bx = b.x + b.w; dir = -1; }
      else { ax = a.x + a.w; bx = b.x + b.w; dir = 1; side = 2; }   // stacked: loop round the right
      var ay = a.y + Math.min(a.h / 2, HEAD_HEIGHT + 20);
      var by = b.y + HEAD_HEIGHT / 2;
      var bend = Math.max(30, Math.abs(bx - ax) * 0.4);
      return "M" + ax + " " + ay + "C" + (ax + bend * dir) + " " + ay + " " +
        (bx - bend * (dir - side)) + " " + by + " " + bx + " " + by;
    }

    function arrowMarkup(edge) {
      var b = edge.to;
      var pointsLeft = edge.from !== b && b.x > edge.from.x + edge.from.w;
      var x = pointsLeft ? b.x : b.x + b.w;
      var y = b.y + HEAD_HEIGHT / 2;
      var d = pointsLeft ? 7 : -7;
      return '<path class="erd-arrow" d="M' + x + " " + y + "L" + (x - d) + " " + (y - 4) +
        "L" + (x - d) + " " + (y + 4) + 'z"></path>';
    }

    function redrawEdges() {
      var paths = edgeLayer.querySelectorAll(".erd-edge");
      var arrows = edgeLayer.querySelectorAll(".erd-arrow");
      edges.forEach(function (edge, index) {
        if (paths[index]) paths[index].setAttribute("d", edgePath(edge));
        if (arrows[index]) {
          var markup = arrowMarkup(edge);
          arrows[index].setAttribute("d", markup.match(/d="([^"]+)"/)[1]);
        }
      });
    }

    function render() {
      if (!svg) init();
      if (!state.schema) return;
      if (!dirty) return;
      dirty = false;

      var showColumns = $("erd-columns").checked;
      var linkedOnly = $("erd-linked").checked;
      var relations = (state.schema.relations || []).filter(function (relation) {
        return relation.resolved;
      });

      var tables = state.schema.tables;
      if (linkedOnly) {
        var connected = {};
        relations.forEach(function (relation) {
          connected[relation.from_table.toLowerCase()] = true;
          connected[relation.to_table.toLowerCase()] = true;
        });
        tables = tables.filter(function (table) { return connected[table.name.toLowerCase()]; });
      }

      $("erd-count").textContent = count(tables.length, "table") + ", " + count(relations.length, "relation");

      if (!tables.length) {
        nodeLayer.innerHTML = "";
        edgeLayer.innerHTML = "";
        return;
      }

      // Drawing the lines in is per-edge work, so very large schemas skip it.
      var enter = entering && !state.schema.partial && tables.length <= 150;
      if (!state.schema.partial) entering = false;
      svg.classList.toggle("enter", enter);
      if (enter) setTimeout(function () { svg.classList.remove("enter"); }, 1800);

      layout(tables, relations, showColumns);
      edgeLayer.innerHTML = edges.map(function (edge) {
        return '<path class="erd-edge" pathLength="1" d="' + edgePath(edge) + '"></path>';
      }).join("") + edges.map(arrowMarkup).join("");
      nodeLayer.innerHTML = nodes.map(nodeMarkup).join("");
      nodes.forEach(function (node) {
        node.el = nodeLayer.querySelector('[data-name="' + cssEscape(node.name) + '"]');
      });
      place(fitted());
    }

    function cssEscape(value) { return value.replace(/["\\]/g, "\\$&"); }

    function applyTransform() {
      root.setAttribute("transform", "translate(" + tx + "," + ty + ") scale(" + scale + ")");
      // The dot grid belongs to the canvas, so it pans and zooms with it.
      var gap = 24 * scale;
      while (gap < 16) gap *= 2;
      while (gap > 44) gap /= 2;
      var canvas = $("diagram-wrap").style;
      canvas.backgroundSize = gap + "px " + gap + "px";
      canvas.backgroundPosition = tx + "px " + ty + "px";
    }

    // ---- camera. One motion runs at a time and any new gesture takes over.

    var stopCamera = null, zoomTarget = null;

    // Layout size rather than getBoundingClientRect, which a pane transition scales.
    function viewport() {
      return { width: $("diagram-wrap").clientWidth, height: $("diagram-wrap").clientHeight };
    }

    function halt() {
      if (stopCamera) stopCamera();
      stopCamera = null;
      zoomTarget = null;
    }

    function place(next) {
      if (!next) return;
      halt();
      scale = next.scale; tx = next.tx; ty = next.ty;
      applyTransform();
    }

    function glide(next) {
      if (!next) return;
      halt();
      var from = { scale: scale, tx: tx, ty: ty };
      stopCamera = Motion.spring({ duration: 0.5 }, function (p) {
        scale = from.scale + (next.scale - from.scale) * p;
        tx = from.tx + (next.tx - from.tx) * p;
        ty = from.ty + (next.ty - from.ty) * p;
        applyTransform();
      });
    }

    function everyFrame(step) {
      var last = performance.now(), frame;
      function tick(now) {
        var dt = Math.min(48, Math.max(0, now - last));
        last = now;
        if (step(dt) !== false) frame = requestAnimationFrame(tick);
      }
      frame = requestAnimationFrame(tick);
      return function () { cancelAnimationFrame(frame); };
    }

    function fitted() {
      if (!nodes.length) return null;
      var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      nodes.forEach(function (node) {
        minX = Math.min(minX, node.x); minY = Math.min(minY, node.y);
        maxX = Math.max(maxX, node.x + node.w); maxY = Math.max(maxY, node.y + node.h);
      });
      var box = viewport();
      var padX = 40, padY = 66;       // clears the floating controls
      var next = Math.max(0.08, Math.min(
        (box.width - padX * 2) / Math.max(1, maxX - minX),
        (box.height - padY * 2) / Math.max(1, maxY - minY),
        1.1
      ));
      return {
        scale: next,
        tx: (box.width - (maxX + minX) * next) / 2,
        ty: (box.height - (maxY + minY) * next) / 2,
      };
    }

    function scaleTo(next, cx, cy) {
      tx = cx - (cx - tx) * (next / scale);
      ty = cy - (cy - ty) * (next / scale);
      scale = next;
      applyTransform();
    }

    /* Zooms about a point. Wheel notches and buttons move a target that the
     * scale chases, so quick repeats add up instead of restarting. */
    function zoomBy(factor, cx, cy, direct) {
      var box = viewport();
      cx = cx === undefined ? box.width / 2 : cx;
      cy = cy === undefined ? box.height / 2 : cy;
      var target = Math.max(0.08, Math.min(3, (zoomTarget || scale) * factor));
      halt();
      if (direct || Motion.reduced()) { scaleTo(target, cx, cy); return; }
      zoomTarget = target;
      stopCamera = everyFrame(function (dt) {
        var next = scale * Math.pow(target / scale, 1 - Math.exp(-dt / 70));
        if (Math.abs(target / next - 1) < 0.001) {
          scaleTo(target, cx, cy);
          zoomTarget = null;
          return false;
        }
        scaleTo(next, cx, cy);
      });
    }

    // A flicked canvas keeps going and slows down like a scroll view.
    function coast(vx, vy) {
      if (Motion.reduced() || Math.hypot(vx, vy) < 0.12) return;
      halt();
      stopCamera = everyFrame(function (dt) {
        var decay = Math.exp(-dt / 325);
        tx += vx * dt; ty += vy * dt;
        vx *= decay; vy *= decay;
        applyTransform();
        return Math.hypot(vx, vy) > 0.02;
      });
    }

    function highlight(node) {
      var hot = {};
      if (node) {
        hot[node.key] = true;
        node.links.forEach(function (edge) {
          hot[edge.from.key] = true;
          hot[edge.to.key] = true;
        });
      }
      nodes.forEach(function (item) {
        if (!item.el) return;
        item.el.classList.toggle("hot", !!node && item.key === node.key);
        item.el.classList.toggle("dim", !!node && !hot[item.key]);
      });
      var paths = edgeLayer.querySelectorAll(".erd-edge");
      var arrows = edgeLayer.querySelectorAll(".erd-arrow");
      edges.forEach(function (edge, index) {
        var on = !!node && (edge.from.key === node.key || edge.to.key === node.key);
        [paths[index], arrows[index]].forEach(function (el) {
          if (!el) return;
          el.classList.toggle("hot", on);
          el.classList.toggle("dim", !!node && !on);
        });
      });
    }

    function focus(name) {
      var node = byName[String(name).toLowerCase()];
      highlight(node || null);
      if (!node) return;
      var box = viewport();
      var next = Math.max(scale, 0.9);
      glide({
        scale: next,
        tx: box.width / 2 - (node.x + node.w / 2) * next,
        ty: box.height / 2 - (node.y + node.h / 2) * next,
      });
    }

    function bindInteractions() {
      var drag = null;

      svg.addEventListener("pointerdown", function (event) {
        if (event.button !== 0 || !event.isPrimary) return;
        halt();
        var target = event.target.closest(".erd-node");
        drag = { startX: event.clientX, startY: event.clientY, moved: false, trail: [] };
        if (target) {
          drag.node = byName[target.dataset.name.toLowerCase()];
          drag.ox = drag.node.x; drag.oy = drag.node.y;
        } else {
          drag.pan = true;
          drag.ox = tx; drag.oy = ty;
          svg.classList.add("panning");
        }
        event.preventDefault();
      });

      window.addEventListener("pointermove", function (event) {
        if (!drag || !event.isPrimary) return;
        var dx = event.clientX - drag.startX;
        var dy = event.clientY - drag.startY;
        if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 3) {
          drag.moved = true;
          if (drag.node) drag.node.el.classList.add("held");
        }
        if (drag.pan) {
          tx = drag.ox + dx;
          ty = drag.oy + dy;
          drag.trail.push({ t: performance.now(), x: tx, y: ty });
          if (drag.trail.length > 12) drag.trail.shift();
          applyTransform();
        } else if (drag.moved) {
          drag.node.x = drag.ox + dx / scale;
          drag.node.y = drag.oy + dy / scale;
          drag.node.el.setAttribute("transform",
            "translate(" + drag.node.x + "," + drag.node.y + ")");
          redrawEdges();
        }
      });

      function release(cancelled) {
        if (!drag) return;
        var ended = drag;
        drag = null;
        svg.classList.remove("panning");
        if (ended.node) {
          ended.node.el.classList.remove("held");
          if (!ended.moved && !cancelled) openTable(ended.node.name);
          return;
        }
        // Speed over the last moments of the drag; a pause before letting go is no flick.
        var now = performance.now();
        var recent = ended.trail.filter(function (point) { return now - point.t < 90; });
        if (cancelled || recent.length < 2) return;
        var first = recent[0], last = recent[recent.length - 1];
        var span = Math.max(8, last.t - first.t);
        coast((last.x - first.x) / span, (last.y - first.y) / span);
      }
      window.addEventListener("pointerup", function (event) { if (event.isPrimary) release(false); });
      window.addEventListener("pointercancel", function () { release(true); });

      svg.addEventListener("mouseover", function (event) {
        if (drag) return;
        var target = event.target.closest(".erd-node");
        if (target) highlight(byName[target.dataset.name.toLowerCase()]);
      });
      svg.addEventListener("mouseleave", function () { if (!drag) highlight(null); });

      svg.addEventListener("wheel", function (event) {
        event.preventDefault();
        var box = svg.getBoundingClientRect();
        var delta = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY;
        delta = Math.max(-120, Math.min(120, delta));
        // Trackpads send many small steps that are already smooth; follow them directly.
        var fine = event.ctrlKey || Math.abs(delta) < 40;
        zoomBy(Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.0015)),
          event.clientX - box.left, event.clientY - box.top, fine);
      }, { passive: false });
    }

    return {
      render: render,
      reset: reset,
      fit: function () { glide(fitted()); },
      focus: focus,
      zoomBy: zoomBy,
      rerender: function () { dirty = true; render(); },
      replay: function () { dirty = entering = true; render(); },
    };
  })();

  // ---------------------------------------------------------------- events

  function bind() {
    $("file-input").addEventListener("change", function (event) {
      var file = event.target.files[0];
      event.target.value = "";
      if (file) openLocalFile(file);
    });

    $("upload-input").addEventListener("change", function (event) {
      upload(event.target.files[0]);
      event.target.value = "";
    });

    // Dropping a file anywhere opens it in place; it is never sent anywhere.
    window.addEventListener("dragover", function (event) { event.preventDefault(); });
    window.addEventListener("drop", function (event) {
      event.preventDefault();
      if (event.dataTransfer && event.dataTransfer.files.length) {
        openLocalFile(event.dataTransfer.files[0]);
      }
    });

    $("file-filter").addEventListener("input", renderFiles);

    $("file-list").addEventListener("click", function (event) {
      var del = event.target.closest("[data-del]");
      if (del) { event.stopPropagation(); remove(del.dataset.del, del.closest(".file")); return; }
      var close = event.target.closest("[data-close]");
      if (close) { event.stopPropagation(); closeLocal(close.dataset.close, close.closest(".file")); return; }
      var file = event.target.closest(".file");
      if (!file) return;
      if (file.dataset.kind === "local") {
        var entry = null;
        state.local.forEach(function (item) {
          if (item.name === file.dataset.name) entry = item;
        });
        if (entry) openLocalFile(entry.file);
      } else {
        selectFile(file.dataset.name);
      }
    });

    $("tabs").addEventListener("click", function (event) {
      var tab = event.target.closest(".tab");
      if (tab) setView(tab.dataset.view);
    });

    $("btn-back").addEventListener("click", function () { setView(state.view); });

    $("table-filter").addEventListener("input", debounce(renderTables, 120));

    $("table-rows").addEventListener("click", function (event) {
      var row = event.target.closest("[data-table]");
      if (row) {
        state.query = "";
        $("row-filter").value = "";
        openTable(row.dataset.table);
      }
    });

    var search = debounce(function (table, text) {
      if (!table || state.table !== table) return;     // left before typing settled
      state.query = text.trim();
      openTable(table, 1);
    }, 260);
    $("row-filter").addEventListener("input", function (event) {
      search(state.table, event.target.value);
    });

    $("page-first").addEventListener("click", function () { openTable(state.table, 1); });
    $("page-prev").addEventListener("click", function () { openTable(state.table, state.page - 1); });
    $("page-next").addEventListener("click", function () { openTable(state.table, state.page + 1); });
    $("page-last").addEventListener("click", function () {
      openTable(state.table, (state.current && state.current.total_pages) || 1);
    });
    $("page-size").addEventListener("change", function (event) {
      state.pageSize = parseInt(event.target.value, 10);
      openTable(state.table, 1);
    });

    $("btn-structure").addEventListener("click", function () {
      renderStructure();
      showPane("structure");
    });
    $("btn-back-data").addEventListener("click", function () { showPane("data"); });

    $("struct").addEventListener("click", function (event) {
      var link = event.target.closest("[data-goto]");
      if (link) {
        state.query = "";
        $("row-filter").value = "";
        openTable(link.dataset.goto);
      }
    });

    $("erd-columns").addEventListener("change", erd.replay);
    $("erd-linked").addEventListener("change", erd.replay);
    $("erd-focus").addEventListener("input", debounce(function (event) {
      erd.focus(event.target.value.trim());
    }, 200));
    $("erd-in").addEventListener("click", function () { erd.zoomBy(1.2); });
    $("erd-out").addEventListener("click", function () { erd.zoomBy(1 / 1.2); });
    $("erd-fit").addEventListener("click", erd.fit);

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && state.table && !$("alert").open) {
        if ($("pane-structure").classList.contains("active")) showPane("data");
        else setView(state.view);
      }
    });
  }

  // ---------------------------------------------------------------- boot

  async function boot() {
    bind();
    renderCrumbs();
    await loadFiles();

    var route = readHash();
    var known = state.files.some(function (file) { return file.name === route.file; });
    if (route.file && known) {
      await selectFile(route.file);
      if (route.table === "~diagram") setView("diagram");
      else if (route.table) openTable(route.table);
    } else if (state.files.length === 1) {
      await selectFile(state.files[0].name);
    }
    state.booting = false;
  }

  boot();
})();
