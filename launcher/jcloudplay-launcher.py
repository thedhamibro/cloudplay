#!/usr/bin/env python3
"""JioCloudPlay launcher: a native GTK4 game picker for JioGamesCloud.

Reads the catalog written by `electron . --export-catalog`, shows a searchable cover grid and
starts the game window with `electron . --game <id>`. It never touches the stream itself.

Keys: type to search, Enter launches the top result, Down moves into the grid, Enter launches the
selected game, Ctrl+D favourite, Ctrl+M add/remove the game in the app menu, Ctrl+R refresh catalog,
Ctrl+1/2/3 All/Favourites/Recent, Escape clears the search.

Playtime comes from the game window (playtime.jsonl, one line per finished session). `--playtime` prints it.

No window: `--add-entry ID`, `--remove-entry ID`, `--list-entries` and `--refresh-entries` manage the
app menu entries (see entries.py).
"""
import json
import os
import shutil
import subprocess
import sys
import queue
import threading
import time
import urllib.request
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor

import gi

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import entries  # noqa: E402

gi.require_version('Gtk', '4.0')
gi.require_version('Adw', '1')
gi.require_version('GdkPixbuf', '2.0')
from gi.repository import Adw, Gdk, GdkPixbuf, Gio, GLib, GObject, Gtk  # noqa: E402

HOME = os.path.expanduser('~')
# The repo root: the launcher lives in <root>/launcher, the Electron app in <root>.
APP_DIR = os.environ.get('JCP_APP_DIR', os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ELECTRON = f'{APP_DIR}/node_modules/electron/dist/electron'
CACHE = os.path.join(os.environ.get('XDG_CACHE_HOME', f'{HOME}/.cache'), 'jcloudplay')
CATALOG = os.environ.get('JCP_CATALOG', f'{CACHE}/catalog.json')
FEATURED = os.environ.get('JCP_FEATURED', f'{CACHE}/featured.json')
ART_DIR = f'{CACHE}/art'
THUMB_DIR = f'{CACHE}/thumbs'   # small copies of the covers: decoding the 1280x720 originals is slow
LOGS_DIR = f'{CACHE}/logs'
KEEP_LOGS = 30
ART_PX = 240          # decoded cover height in pixels (shown at about 176)
TEX_CACHE_MAX = 300   # decoded covers kept in memory
CONF_DIR = os.path.join(os.environ.get('XDG_CONFIG_HOME', f'{HOME}/.config'), 'jcloudplay')
STATE_FILE = f'{CONF_DIR}/launcher.json'
PLAYTIME_FILE = os.path.join(os.environ.get('JCP_PLAYTIME_DIR') or CONF_DIR, 'playtime.jsonl')
SETTINGS_FILE = f'{CONF_DIR}/settings.json'
DEFAULT_SETTINGS = {'autoSkip': True, 'hudOnStart': False, 'bitrateMbps': 8, 'recordDir': '', 'screenshotDir': '', 'lowLatency': False, 'fastLaunch': True, 'recordEngine': 'gpu', 'recordHeight': 0, 'recordFps': 0}
STALE_DAYS = 7
EXTRA_ELECTRON_ARGS = os.environ.get('JCP_ELECTRON_ARGS', '').split()
# Match the session: Wayland when there is a Wayland socket, X11 otherwise. Same rule as scripts/start.sh.
OZONE_FLAG = f"--ozone-platform={'wayland' if os.environ.get('WAYLAND_DISPLAY') else 'x11'}"

CSS = b"""
.jcp-card { padding: 6px; border-radius: 14px; }
.jcp-art { border-radius: 10px; background: alpha(currentColor, 0.08); }
.jcp-name { font-weight: 600; }
.jcp-sub { opacity: 0.6; font-size: 0.85em; }
gridview > child { border-radius: 14px; }
.jcp-star { margin: 6px; }
.jcp-badge { margin: 6px; padding: 7px; border-radius: 999px; }
"""


class Game(GObject.Object):
    __gtype_name__ = 'JcpGame'

    def __init__(self, d):
        super().__init__()
        self.d = d
        self.play = None   # playtime totals: {'secs', 'sessions', 'last'} or None
        self.id = int(d['id'])
        self.name = d.get('name') or f'Game {self.id}'
        self.search = ' '.join(
            [self.name, d.get('category', ''), d.get('partner', ''), ' '.join(d.get('tags', []))]
        ).casefold()

    def tooltip(self):
        d = self.d
        bits = [self.name]
        meta = ' · '.join(x for x in [d.get('category'), d.get('partner'), d.get('age')] if x)
        if meta:
            bits.append(meta)
        if self.play:
            bits.append(play_text(self.play))
        if d.get('desc'):
            bits.append(d['desc'])
        return '\n'.join(bits)


def duration_text(secs):
    secs = int(secs)
    if secs < 60:
        return f'{secs} s'
    mins = secs // 60
    if mins < 60:
        return f'{mins} min'
    h, m = divmod(mins, 60)
    return f'{h} h {m:02d} min' if m else f'{h} h'


def ago_text(ts_ms):
    d = max(0, time.time() - ts_ms / 1000)
    if d < 3600:
        return 'just now' if d < 120 else f'{int(d // 60)} min ago'
    if d < 86400:
        return f'{int(d // 3600)} h ago'
    days = int(d // 86400)
    return 'yesterday' if days == 1 else f'{days} days ago'


def play_text(p):
    n = p['sessions']
    return f'Played {duration_text(p["secs"])} in {n} session{"" if n == 1 else "s"}, last {ago_text(p["last"])}'


def load_playtime(path=None):
    """Totals per game from the session log: {id: {'secs', 'sessions', 'last'}}. Bad lines are skipped."""
    totals = {}
    try:
        with open(path or PLAYTIME_FILE, encoding='utf-8') as f:
            for line in f:
                try:
                    r = json.loads(line)
                    gid, secs, end = int(r['id']), int(r['secs']), int(r['end'])
                except (ValueError, KeyError, TypeError):
                    continue
                t = totals.setdefault(gid, {'secs': 0, 'sessions': 0, 'last': 0})
                t['secs'] += secs
                t['sessions'] += 1
                t['last'] = max(t['last'], end)
    except OSError:
        pass
    return totals


class Cell:
    """Widgets and state for one visible grid cell."""

    def __init__(self, pic, label, sub, star, badge=None):
        self.pic, self.label, self.sub, self.star, self.badge = pic, label, sub, star, badge
        self.game = None
        self.pos = 0
        self.star_handler = None


def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


class Launcher(Adw.Application):
    def __init__(self):
        super().__init__(application_id='dev.sehajj.jcloudplay.launcher', flags=Gio.ApplicationFlags.NON_UNIQUE)
        self.win = None
        self.cells = {}
        self.pool = ThreadPoolExecutor(max_workers=6)
        self.fetching = set()
        self.decoding = {}  # cover id -> best priority queued so far (lower is sooner)
        # Top of the list first: the grid builds many more cells than fit on screen, and the covers the
        # user can see must not wait behind the ones far below.
        self.decode_q = queue.PriorityQueue()
        self.decode_n = 0
        for _ in range(3):
            threading.Thread(target=self.decode_loop, daemon=True).start()
        self.tex_cache = OrderedDict()
        self.proc = None
        self.refreshing = False
        state = load_json(STATE_FILE, {})
        self.fav = set(state.get('favorites', []))
        self.entry_ids = entries.installed_ids()   # games that have an app menu entry
        self.playtime = load_playtime()
        self.play_stamp = self.play_mtime()
        self.recent = list(state.get('recent', []))
        self.mode = 'all'
        self.sort = 'name'
        self.category = ''
        self.vendor = ''
        self.query = ''
        self.cats = []
        self.vendors = []
        self.rows = []      # site home page rows: [{'name', 'ids'}]
        self.row = None     # selected row
        self.settings = {**DEFAULT_SETTINGS, **{k: v for k, v in load_json(SETTINGS_FILE, {}).items() if k in DEFAULT_SETTINGS}}
        os.makedirs(ART_DIR, exist_ok=True)
        os.makedirs(LOGS_DIR, exist_ok=True)
        os.makedirs(CONF_DIR, exist_ok=True)

    # ---------- UI ----------
    def do_activate(self):
        if self.win:
            self.win.present()
            return
        prov = Gtk.CssProvider()
        prov.load_from_data(CSS)
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), prov, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)

        self.win = win = Adw.ApplicationWindow(application=self, title='JioCloudPlay', default_width=1180, default_height=800)
        win.connect('notify::is-active', lambda w, _p: w.is_active() and self.reload_playtime())
        self.toasts = Adw.ToastOverlay()
        tv = Adw.ToolbarView()
        self.toasts.set_child(tv)
        win.set_content(self.toasts)

        header = Adw.HeaderBar()
        self.search = Gtk.SearchEntry(placeholder_text='Search games, genres, vendors', hexpand=False, width_chars=34)
        self.search.set_key_capture_widget(win)
        self.search.connect('search-changed', self.on_search)
        self.search.connect('activate', self.on_search_enter)
        self.search.connect('stop-search', self.on_stop_search)
        kc = Gtk.EventControllerKey()
        kc.connect('key-pressed', self.on_search_key)
        self.search.add_controller(kc)
        header.set_title_widget(self.search)

        tabs = Gtk.Box(css_classes=['linked'])
        self.tab_btns = {}
        first = None
        for key, label in (('all', 'All'), ('fav', 'Favourites'), ('recent', 'Recent')):
            b = Gtk.ToggleButton(label=label)
            if first is None:
                first = b
            else:
                b.set_group(first)
            b.connect('toggled', self.on_tab, key)
            tabs.append(b)
            self.tab_btns[key] = b
        first.set_active(True)
        header.pack_start(tabs)

        self.spinner = Gtk.Spinner()
        refresh = Gtk.Button(icon_name='view-refresh-symbolic', tooltip_text='Refresh catalog (Ctrl+R)')
        refresh.connect('clicked', lambda *_: self.refresh_catalog(True))
        self.refresh_btn = refresh
        login = Gtk.Button(icon_name='avatar-default-symbolic', tooltip_text='Log in to JioGames Cloud')
        login.connect('clicked', lambda *_: self.open_login())
        header.pack_end(login)
        logs_btn = Gtk.Button(icon_name='utilities-terminal-symbolic', tooltip_text='Logs (Ctrl+L)')
        logs_btn.connect('clicked', lambda *_: self.show_logs())
        header.pack_end(logs_btn)
        menu = Gio.Menu()
        menu.append('Settings', 'app.settings')
        menu.append('Open recordings folder', 'app.open-rec')
        menu.append('Open screenshots folder', 'app.open-shots')
        menu.append('Open logs folder', 'app.open-logs')
        header.pack_end(Gtk.MenuButton(icon_name='open-menu-symbolic', menu_model=menu, tooltip_text='More'))
        sa = Gio.SimpleAction.new('settings', None)
        sa.connect('activate', lambda *_: self.show_settings())
        self.add_action(sa)
        for name, path in (('open-rec', f'{HOME}/Videos/JCloudPlay'), ('open-shots', f'{HOME}/Pictures/JCloudPlay'),
                           ('open-logs', LOGS_DIR)):
            act = Gio.SimpleAction.new(name, None)
            act.connect('activate', lambda a, p, d=path: self.open_dir(d))
            self.add_action(act)
        header.pack_end(refresh)
        header.pack_end(self.spinner)
        tv.add_top_bar(header)

        filters = Gtk.Box(spacing=8, margin_start=12, margin_end=12, margin_top=6, margin_bottom=6)
        self.cat_dd = Gtk.DropDown.new_from_strings(['All categories'])
        self.cat_dd.connect('notify::selected', self.on_cat)
        self.ven_dd = Gtk.DropDown.new_from_strings(['All vendors'])
        self.ven_dd.connect('notify::selected', self.on_vendor)
        self.row_dd = Gtk.DropDown.new_from_strings(['All games'])
        self.row_dd.set_tooltip_text('Lists from the Jio Games home page')
        self.row_dd.connect('notify::selected', self.on_row)
        self.sort_dd = Gtk.DropDown.new_from_strings(['A to Z', 'Newest first', 'Most played', 'Last played'])
        self.sort_dd.connect('notify::selected', self.on_sort)
        self.count = Gtk.Label(hexpand=True, halign=Gtk.Align.END, css_classes=['jcp-sub'])
        filters.append(self.row_dd)
        filters.append(self.cat_dd)
        filters.append(self.ven_dd)
        filters.append(self.sort_dd)
        filters.append(self.count)
        tv.add_top_bar(filters)

        self.store = Gio.ListStore.new(Game)
        self.filter = Gtk.CustomFilter.new(lambda item, *_: self.match(item), None)
        self.fmodel = Gtk.FilterListModel(model=self.store, filter=self.filter)
        self.sorter = Gtk.CustomSorter.new(self.compare, None)
        self.smodel = Gtk.SortListModel(model=self.fmodel, sorter=self.sorter)
        self.sel = Gtk.SingleSelection(model=self.smodel, autoselect=True)
        self.fmodel.connect('items-changed', lambda *_: self.update_view())

        factory = Gtk.SignalListItemFactory()
        factory.connect('setup', self.on_setup)
        factory.connect('bind', self.on_bind)
        factory.connect('unbind', self.on_unbind)
        factory.connect('teardown', self.on_teardown)
        self.grid = Gtk.GridView(model=self.sel, factory=factory, min_columns=2, max_columns=10, single_click_activate=True)
        self.grid.connect('activate', self.on_activate)
        scroll = self.scroll = Gtk.ScrolledWindow(child=self.grid, vexpand=True, hscrollbar_policy=Gtk.PolicyType.NEVER)
        self.fill_pending = False
        self.fill_retries = 0
        for sig in ('value-changed', 'changed'):
            scroll.get_vadjustment().connect(sig, lambda *_: self.schedule_fill())

        self.empty = Adw.StatusPage(icon_name='system-search-symbolic', title='No games found')
        self.loading = Adw.StatusPage(icon_name='folder-download-symbolic', title='Loading the game list',
                                      description='Fetching the catalog from JioGames Cloud. You need to be logged in once.')
        self.stack = Gtk.Stack()
        self.stack.add_named(scroll, 'grid')
        self.stack.add_named(self.empty, 'empty')
        self.stack.add_named(self.loading, 'loading')
        tv.set_content(self.stack)

        sc = Gtk.ShortcutController()
        sc.set_scope(Gtk.ShortcutScope.GLOBAL)

        def add_sc(trigger, fn):
            sc.add_shortcut(Gtk.Shortcut.new(Gtk.ShortcutTrigger.parse_string(trigger),
                                             Gtk.CallbackAction.new(lambda *_: (fn(), True)[1])))

        add_sc('<Control>d', self.toggle_fav_selected)
        add_sc('<Control>m', self.toggle_entry_selected)
        add_sc('<Control>r', lambda: self.refresh_catalog(True))
        add_sc('<Control>1', lambda: self.tab_btns['all'].set_active(True))
        add_sc('<Control>2', lambda: self.tab_btns['fav'].set_active(True))
        add_sc('<Control>3', lambda: self.tab_btns['recent'].set_active(True))
        add_sc('<Control>l', self.show_logs)
        add_sc('<Control>comma', self.show_settings)
        add_sc('<Control>q', self.quit)
        win.add_controller(sc)

        win.present()
        self.load_catalog()
        self.grid.grab_focus()
        if not os.path.exists(CATALOG):
            self.refresh_catalog(False)
        elif time.time() - os.path.getmtime(CATALOG) > STALE_DAYS * 86400:
            self.refresh_catalog(False)

    # ---------- catalog ----------
    def load_catalog(self):
        data = load_json(CATALOG, None)
        # Dead listings: the export marks games whose details the API refuses as unavailable, and a
        # listing with no cover art at all is a placeholder, so there is nothing to launch.
        games = [Game(g) for g in (data or {}).get('games', [])
                 if g.get('active', True) and not g.get('comingSoon') and not g.get('unavailable')
                 and (g.get('banner') or g.get('square'))]
        self.fetched_at = (data or {}).get('fetchedAt', '')
        self.store.splice(0, self.store.get_n_items(), games)
        cats = sorted({g.d.get('category') for g in games if g.d.get('category')})
        vens = sorted({g.d.get('partner') for g in games if g.d.get('partner')})
        self.cats, self.vendors = cats, vens
        self.cat_dd.set_model(Gtk.StringList.new(['All categories'] + cats))
        self.ven_dd.set_model(Gtk.StringList.new(['All vendors'] + vens))
        self.category = self.vendor = ''
        known = {g.id for g in games}
        for g in games:
            g.play = self.playtime.get(g.id)
        rows = []
        for r in (load_json(FEATURED, None) or {}).get('rows', []):
            ids = [i for i in dict.fromkeys(r.get('ids', [])) if i in known]
            if len(ids) >= 3 and r.get('name'):
                rows.append({'name': r['name'], 'ids': ids})
        self.rows, self.row = rows, None
        self.row_dd.set_model(Gtk.StringList.new(['All games'] + [r['name'] for r in rows]))
        self.row_dd.set_visible(bool(rows))
        self.refilter()
        self.update_view()
        self.sync_entries(games)

    def refresh_catalog(self, announce):
        if self.refreshing:
            return
        if not os.path.exists(ELECTRON):
            self.toast('Electron is missing. Run npm install in ~/cloudplay')
            return
        self.refreshing = True
        self.spinner.start()
        self.refresh_btn.set_sensitive(False)
        before = getattr(self, 'fetched_at', '')
        if announce:
            self.toast('Refreshing the game list...')

        def work():
            try:
                log = self.new_log('catalog')
                rc = subprocess.run([ELECTRON, '.', OZONE_FLAG, '--export-catalog'], cwd=APP_DIR,
                                    stdout=log, stderr=log, timeout=150).returncode
            except Exception:
                rc = 1
            GLib.idle_add(self.on_refreshed, rc, before, announce)

        threading.Thread(target=work, daemon=True).start()

    def on_refreshed(self, rc, before, announce):
        self.refreshing = False
        self.spinner.stop()
        self.refresh_btn.set_sensitive(True)
        data = load_json(CATALOG, None)
        new_stamp = (data or {}).get('fetchedAt', '')
        if rc == 2:
            self.toast('Not logged in. Click the person icon to log in, then refresh.')
        elif rc != 0:
            self.toast('Could not refresh the game list')
        elif new_stamp == before and before:
            self.toast('Could not refresh. Is a game window open?')
        else:
            self.load_catalog()
            if announce:
                self.toast(f'Game list updated: {self.store.get_n_items()} games')
        if self.store.get_n_items() == 0:
            self.update_view()
        return False

    def open_login(self):
        self.spawn(['--login'], 'login')
        self.toast('Log in in the window that opens, then close it and press Refresh')

    # ---------- filtering ----------
    def match(self, g):
        if self.mode == 'fav' and g.id not in self.fav:
            return False
        if self.mode == 'recent' and g.id not in self.recent:
            return False
        if self.row and g.id not in self.row['ids']:
            return False
        if self.category and g.d.get('category') != self.category:
            return False
        if self.vendor and g.d.get('partner') != self.vendor:
            return False
        if self.query:
            return all(w in g.search for w in self.query.split())
        return True

    def compare(self, a, b, *_):
        if self.mode == 'recent':
            ia, ib = self.recent.index(a.id), self.recent.index(b.id)
            return (ia > ib) - (ia < ib)
        if self.row:
            ia, ib = self.row['ids'].index(a.id), self.row['ids'].index(b.id)
            return (ia > ib) - (ia < ib)
        if self.sort in ('most', 'last'):
            key = 'secs' if self.sort == 'most' else 'last'
            pa, pb = (a.play or {}).get(key, 0), (b.play or {}).get(key, 0)
            if pa != pb:
                return -1 if pa > pb else 1
        if self.sort == 'newest':
            ra, rb = a.d.get('released', ''), b.d.get('released', '')
            if ra != rb:
                return -1 if ra > rb else 1
        na, nb = a.name.casefold(), b.name.casefold()
        return (na > nb) - (na < nb)

    def refilter(self):
        if not hasattr(self, 'sorter'):
            return
        self.filter.changed(Gtk.FilterChange.DIFFERENT)
        self.sorter.changed(Gtk.SorterChange.DIFFERENT)

    def update_view(self):
        if not hasattr(self, 'stack'):
            return
        n = self.fmodel.get_n_items()
        total = self.store.get_n_items()
        self.count.set_text(f'{n} of {total} games' if total else '')
        if total == 0:
            self.stack.set_visible_child_name('loading')
        elif n == 0:
            self.empty.set_description({'fav': 'Star a game with Ctrl+D to see it here.',
                                        'recent': 'Games you launch show up here.'}.get(self.mode, 'Try a different search or filter.'))
            self.stack.set_visible_child_name('empty')
        else:
            self.stack.set_visible_child_name('grid')

    def on_search(self, entry):
        self.query = entry.get_text().strip().casefold()
        # Type-to-search: on X11 the first key reaches the box but focus stays on the grid, so the
        # rest of the word is lost. Move focus over, keeping the cursor at the end.
        if entry.get_text() and entry.get_focus_child() is None:
            entry.get_delegate().grab_focus_without_selecting()
            entry.set_position(-1)
        self.refilter()

    def on_search_enter(self, entry):
        if self.smodel.get_n_items():
            self.launch(self.smodel.get_item(0))

    def on_stop_search(self, entry):
        entry.set_text('')
        self.grid.grab_focus()

    def on_search_key(self, ctrl, keyval, keycode, state):
        if keyval == Gdk.KEY_Down and self.smodel.get_n_items():
            self.sel.set_selected(0)
            self.grid.grab_focus()
            return True
        return False

    def on_tab(self, btn, key):
        if btn.get_active():
            self.mode = key
            self.refilter()
            self.update_view()

    def on_sort(self, dd, _p):
        self.sort = ('name', 'newest', 'most', 'last')[dd.get_selected()]
        self.refilter()

    def open_dir(self, path):
        os.makedirs(path, exist_ok=True)
        subprocess.Popen(['xdg-open', path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

    def on_cat(self, dd, _p):
        i = dd.get_selected()
        self.category = '' if i == 0 else self.cats[i - 1]
        self.refilter()

    def on_row(self, dd, _p):
        i = dd.get_selected()
        self.row = None if i == 0 or i > len(self.rows) else self.rows[i - 1]
        self.refilter()

    def on_vendor(self, dd, _p):
        i = dd.get_selected()
        self.vendor = '' if i == 0 else self.vendors[i - 1]
        self.refilter()

    # ---------- cells ----------
    def on_setup(self, f, li):
        pic = Gtk.Picture(content_fit=Gtk.ContentFit.COVER, can_shrink=True, css_classes=['jcp-art'])
        pic.set_size_request(176, 176)
        star = Gtk.ToggleButton(icon_name='non-starred-symbolic', halign=Gtk.Align.END, valign=Gtk.Align.START,
                                css_classes=['circular', 'osd', 'jcp-star'], tooltip_text='Favourite (Ctrl+D)', focusable=False)
        badge = Gtk.Image(icon_name='view-pin-symbolic', halign=Gtk.Align.START, valign=Gtk.Align.START,
                          css_classes=['osd', 'jcp-badge'], tooltip_text='In the app menu (Ctrl+M)', visible=False)
        ov = Gtk.Overlay(child=pic)
        ov.add_overlay(star)
        ov.add_overlay(badge)
        label = Gtk.Label(xalign=0, ellipsize=3, max_width_chars=18, css_classes=['jcp-name'])
        sub = Gtk.Label(xalign=0, ellipsize=3, max_width_chars=22, css_classes=['jcp-sub'])
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2, css_classes=['jcp-card'])
        box.append(ov)
        box.append(label)
        box.append(sub)
        li.set_child(box)
        self.cells[li] = Cell(pic, label, sub, star, badge)

    def on_bind(self, f, li):
        cell = self.cells[li]
        g = li.get_item()
        cell.game = g
        cell.pos = li.get_position()
        cell.label.set_text(g.name)
        cell.sub.set_text(' · '.join(x for x in [g.d.get('category'), g.d.get('partner')] if x))
        cell.pic.get_parent().get_parent().set_tooltip_text(g.tooltip())
        cell.star.set_active(g.id in self.fav)
        cell.star.set_icon_name('starred-symbolic' if g.id in self.fav else 'non-starred-symbolic')
        cell.badge.set_visible(g.id in self.entry_ids)
        cell.star_handler = cell.star.connect('toggled', self.on_star, g)
        # GTK binds far more cells than are on screen (321 of 1058 even for a bare GridView), so covers
        # are only loaded for the ones in view; see fill_visible.
        tex = self.tex_cache.get(g.id)
        if tex is not None:
            self.tex_cache.move_to_end(g.id)
            cell.pic.set_paintable(tex)
        else:
            self.schedule_fill()

    def on_unbind(self, f, li):
        cell = self.cells.get(li)
        if cell:
            if cell.star_handler:
                cell.star.disconnect(cell.star_handler)
                cell.star_handler = None
            cell.pic.set_paintable(None)
            cell.game = None

    def on_teardown(self, f, li):
        self.cells.pop(li, None)

    def on_star(self, btn, g):
        self.set_fav(g, btn.get_active())

    def set_fav(self, g, on):
        (self.fav.add if on else self.fav.discard)(g.id)
        self.save_state()
        for cell in self.cells.values():
            if cell.game is g:
                cell.star.set_icon_name('starred-symbolic' if on else 'non-starred-symbolic')
        if self.mode == 'fav':
            self.refilter()

    def toggle_fav_selected(self):
        g = self.sel.get_selected_item()
        if g:
            self.set_fav(g, g.id not in self.fav)
            for cell in self.cells.values():
                if cell.game is g:
                    cell.star.handler_block(cell.star_handler)
                    cell.star.set_active(g.id in self.fav)
                    cell.star.handler_unblock(cell.star_handler)

    # ---------- playtime ----------
    def play_mtime(self):
        try:
            return os.stat(PLAYTIME_FILE).st_mtime_ns
        except OSError:
            return 0

    def reload_playtime(self):
        """Pick up sessions finished since we last looked (a game just ended). Cheap when nothing changed."""
        stamp = self.play_mtime()
        if stamp == self.play_stamp:
            return
        self.play_stamp = stamp
        self.playtime = load_playtime()
        for g in self.store:
            g.play = self.playtime.get(g.id)
        for cell in self.cells.values():
            if cell.game is not None:
                cell.pic.get_parent().get_parent().set_tooltip_text(cell.game.tooltip())
        if self.sort in ('most', 'last'):
            self.refilter()

    def playtime_text(self):
        if not self.playtime:
            return 'Nothing recorded yet. Time is counted while a stream is live.'
        total = sum(t['secs'] for t in self.playtime.values())
        names = {g.id: g.name for g in self.store}
        top = sorted(self.playtime.items(), key=lambda kv: -kv[1]['secs'])[:3]
        best = ', '.join(f'{names.get(i, "game " + str(i))} ({duration_text(t["secs"])})' for i, t in top)
        return f'{duration_text(total)} across {len(self.playtime)} games. Most played: {best}'

    # ---------- app menu entries ----------
    def set_entry(self, g, on):
        """Add or remove the app menu entry of one game (the cover is fetched if needed, so this runs on
        a worker thread and the result comes back to the main loop)."""
        def work():
            try:
                if on:
                    entries.add_entry(g.d, APP_DIR)
                else:
                    entries.remove_entry(g.id)
                ok = True
            except OSError:
                ok = False
            GLib.idle_add(self.entry_done, g, on, ok)
        threading.Thread(target=work, daemon=True).start()

    def entry_done(self, g, on, ok):
        if not ok:
            self.toast(f'Could not write the app menu entry for {g.name}')
            return False
        (self.entry_ids.add if on else self.entry_ids.discard)(g.id)
        for cell in self.cells.values():
            if cell.game is g:
                cell.badge.set_visible(on)
        self.toast(f'{g.name} is now in the app menu' if on else f'{g.name} removed from the app menu')
        return False

    def toggle_entry_selected(self):
        g = self.sel.get_selected_item()
        if g:
            self.set_entry(g, g.id not in self.entry_ids)

    def sync_entries(self, games):
        """After a catalogue load: keep our entries in step (titles, moved repo) and drop dead ones."""
        if not self.entry_ids:
            return
        by_id = {g.id: g.d for g in games}

        def work():
            entries.sync(by_id, APP_DIR)
            GLib.idle_add(self.entries_synced)
        threading.Thread(target=work, daemon=True).start()

    def entries_synced(self):
        self.entry_ids = entries.installed_ids()
        for cell in self.cells.values():
            if cell.game is not None:
                cell.badge.set_visible(cell.game.id in self.entry_ids)
        return False

    # ---------- art ----------
    def art_path(self, g):
        return f'{ART_DIR}/{g.id}.webp'

    def schedule_fill(self, delay=120):
        # One timer at most: a few passes a second while scrolling, never one per frame.
        if not self.fill_pending:
            self.fill_pending = True
            GLib.timeout_add(delay, self.fill_visible)

    def fill_visible(self):
        """Load covers for the cells in view and a couple of rows around them, nearest first."""
        self.fill_pending = False
        adj = self.scroll.get_vadjustment()
        margin = 450
        # Cell bounds relative to the grid are viewport coordinates (0 is the top edge of what is shown).
        lo, hi = -margin, adj.get_page_size() + margin
        mid = adj.get_page_size() / 2
        unplaced = False
        for cell in list(self.cells.values()):
            if cell.game is None or cell.pic.get_paintable() is not None:
                continue
            ok, b = cell.pic.compute_bounds(self.grid)
            if not ok or b.get_width() <= 0:
                unplaced = True  # not laid out yet: the top of the list is the best guess for what is shown
                if cell.pos < 40:
                    self.show_art(cell, cell.pos)
                continue
            y = b.get_y()
            if y + b.get_height() >= lo and y <= hi:
                self.show_art(cell, int(abs(y - mid)))
        if unplaced and self.fill_retries < 20:  # cells not laid out yet, look again shortly
            self.fill_retries += 1
            self.schedule_fill(100)
        else:
            self.fill_retries = 0
        return False

    def show_art(self, cell, prio=0):
        g = cell.game
        tex = self.tex_cache.get(g.id)
        if tex is not None:
            self.tex_cache.move_to_end(g.id)
            cell.pic.set_paintable(tex)
            return
        cell.pic.set_paintable(None)
        path = self.art_path(g)
        if os.path.exists(path):
            self.decode_art(g.id, path, prio)
            return
        url = g.d.get('square') or g.d.get('banner')
        if url and g.id not in self.fetching:
            self.fetching.add(g.id)
            self.pool.submit(self.download, g.id, url, path)

    def decode_art(self, gid, path, pos=0):
        # Covers are 1280x720 files shown at about 176 px. Decoding them on the main thread blocked
        # startup for ~12 s, so decode and shrink on a worker thread and hand the result back.
        if self.decoding.get(gid, 1 << 30) <= pos:
            return  # already queued at least as urgently
        self.decoding[gid] = pos
        self.decode_n += 1
        self.decode_q.put((pos, self.decode_n, gid, path))

    def decode_loop(self):
        while True:
            _pos, _n, gid, path = self.decode_q.get()
            self.decode_worker(gid, path)

    def decode_worker(self, gid, path):
        pb = None
        if gid in self.tex_cache:
            GLib.idle_add(self.tex_ready, gid, None)  # a more urgent copy of this request already ran
            return
        if not any(c.game is not None and c.game.id == gid for c in list(self.cells.values())):
            GLib.idle_add(self.tex_ready, gid, None)  # its cell is gone, do not spend time on it
            return
        thumb = f'{THUMB_DIR}/{gid}.jpg'
        try:
            if os.path.getmtime(thumb) >= os.path.getmtime(path):
                pb = GdkPixbuf.Pixbuf.new_from_file(thumb)
        except (OSError, GLib.Error):
            pb = None
        if pb is None:
            try:
                pb = GdkPixbuf.Pixbuf.new_from_file_at_scale(path, -1, ART_PX, True)
            except GLib.Error:
                try:
                    os.remove(path)
                except OSError:
                    pass
            if pb is not None:
                try:
                    os.makedirs(THUMB_DIR, exist_ok=True)
                    tmp = thumb + '.part'
                    pb.savev(tmp, 'jpeg', ['quality'], ['88'])
                    os.replace(tmp, thumb)
                except (OSError, GLib.Error):
                    pass  # no thumbnail this time, the original still works
        GLib.idle_add(self.tex_ready, gid, pb)

    def tex_ready(self, gid, pb):
        self.decoding.pop(gid, None)
        if pb is None:
            return False
        tex = Gdk.Texture.new_for_pixbuf(pb)
        self.tex_cache[gid] = tex
        while len(self.tex_cache) > TEX_CACHE_MAX:
            self.tex_cache.popitem(last=False)
        for cell in self.cells.values():
            if cell.game is not None and cell.game.id == gid:
                cell.pic.set_paintable(tex)
        return False

    def download(self, gid, url, path):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'JioCloudPlay-launcher'})
            with urllib.request.urlopen(req, timeout=15) as r:
                data = r.read()
            tmp = path + '.part'
            with open(tmp, 'wb') as f:
                f.write(data)
            os.replace(tmp, path)
        except Exception:
            pass
        GLib.idle_add(self.art_ready, gid)

    def art_ready(self, gid):
        self.fetching.discard(gid)
        path = f'{ART_DIR}/{gid}.webp'
        if os.path.exists(path):
            self.decode_art(gid, path)
        return False

    # ---------- launching ----------
    def on_activate(self, grid, pos):
        self.launch(self.smodel.get_item(pos))

    def launch_id(self, gid):
        for i in range(self.store.get_n_items()):
            g = self.store.get_item(i)
            if g.id == gid:
                self.launch(g)
                return
        self.toast(f'Game {gid} not in the catalog')

    def spawn(self, args, tag='app'):
        if not os.path.exists(ELECTRON):
            self.toast('Electron is missing. Run npm install in ~/cloudplay')
            return None
        log = self.new_log(tag)
        return subprocess.Popen([ELECTRON, '.', OZONE_FLAG, *EXTRA_ELECTRON_ARGS, *args], cwd=APP_DIR,
                                stdout=log, stderr=log, stdin=subprocess.DEVNULL, start_new_session=True)

    def launch(self, g):
        if self.spawn(['--game', str(g.id)], f'game-{g.id}') is None:
            return
        self.recent = [g.id] + [x for x in self.recent if x != g.id]
        self.recent = self.recent[:30]
        self.save_state()
        if self.mode == 'recent':
            self.refilter()
        self.toast(f'Launching {g.name}...')

    # ---------- settings ----------
    def save_settings(self):
        tmp = SETTINGS_FILE + '.tmp'
        with open(tmp, 'w') as f:
            json.dump(self.settings, f, indent=1)
        os.replace(tmp, SETTINGS_FILE)

    def show_settings(self):
        st = self.settings
        dlg = Adw.PreferencesDialog(title='Settings')
        page = Adw.PreferencesPage()
        dlg.add(page)

        g1 = Adw.PreferencesGroup(title='In the game window', description='Applies the next time a game starts.')
        page.add(g1)
        skip = Adw.SwitchRow(title='Skip start screens automatically',
                             subtitle='Presses Enter Fullscreen, "press any key" and the green Play button for you')
        skip.set_active(bool(st['autoSkip']))
        skip.connect('notify::active', lambda r, _p: self.set_setting('autoSkip', r.get_active()))
        g1.add(skip)
        hud = Adw.SwitchRow(title='Show the stats HUD when the stream starts',
                            subtitle='You can always toggle it in game with Ctrl+Shift+O')
        hud.set_active(bool(st['hudOnStart']))
        hud.connect('notify::active', lambda r, _p: self.set_setting('hudOnStart', r.get_active()))
        g1.add(hud)
        low = Adw.SwitchRow(title='Low latency playout',
                            subtitle='Plays frames as soon as they arrive. Less delay, but a shaky connection will stutter')
        low.set_active(bool(st.get('lowLatency', False)))
        low.connect('notify::active', lambda r, _p: self.set_setting('lowLatency', r.get_active()))
        g1.add(low)
        fast = Adw.SwitchRow(title='Fast launch',
                             subtitle='Goes straight to the stream. Turn off to open the game page and press Play like the website does')
        fast.set_active(bool(st.get('fastLaunch', True)))
        fast.connect('notify::active', lambda r, _p: self.set_setting('fastLaunch', r.get_active()))
        g1.add(fast)

        g2 = Adw.PreferencesGroup(title='Recording and screenshots',
                                  description='In game: Ctrl+Shift+R records, Ctrl+Shift+P takes a screenshot.')
        page.add(g2)
        adj = Gtk.Adjustment(value=float(st['bitrateMbps']), lower=1, upper=40, step_increment=1, page_increment=4)
        br = Adw.SpinRow(title='Recording bitrate (Mbps)', adjustment=adj)

        def size_hint(row):
            gb = row.get_value() * 3600 / 8 / 1000
            row.set_subtitle(f'About {gb:.1f} GB per hour of video. The stream itself is around 7 Mbps.')

        size_hint(br)

        def on_br(row, _p):
            size_hint(row)
            self.set_setting('bitrateMbps', row.get_value())

        br.connect('notify::value', on_br)
        g2.add(br)
        def choice_row(title, subtitle, key, labels, values, default):
            row = Adw.ComboRow(title=title, subtitle=subtitle, model=Gtk.StringList.new(labels))
            cur = st.get(key, default)
            row.set_selected(values.index(cur) if cur in values else values.index(default))
            row.connect('notify::selected', lambda r, _p: self.set_setting(key, values[r.get_selected()]))
            return row

        if not os.environ.get('WAYLAND_DISPLAY'):
            gpu_tools = ['ffmpeg', 'gpu-screen-recorder']
        elif os.environ.get('HYPRLAND_INSTANCE_SIGNATURE'):
            gpu_tools = ['wf-recorder', 'gpu-screen-recorder']
        else:
            gpu_tools = ['gpu-screen-recorder']
        has_gpu = any(shutil.which(t) for t in gpu_tools)
        g2.add(choice_row('Recording method',
                          'GPU uses the graphics chip, so the game keeps running smoothly. It records the screen area of the game window and your system audio, so keep the window visible. On GNOME and KDE it may first ask what to share: pick the game window'
                          if has_gpu else f'GPU recording needs {gpu_tools[0]} (sudo pacman -S {gpu_tools[0]}). Until then the built-in recorder is used',
                          'recordEngine', ['GPU', 'Built-in (uses the CPU)'], ['gpu', 'software'], 'gpu'))
        g2.add(choice_row('Recording resolution', 'Smaller means less work for the encoder and smaller files. Never above the stream size',
                          'recordHeight', ['Same as the stream', '1080p', '720p', '540p', '480p'], [0, 1080, 720, 540, 480], 0))
        g2.add(choice_row('Recording frame rate', 'Lower is lighter on the encoder',
                          'recordFps', ['Same as the stream', '60 fps', '30 fps', '24 fps'], [0, 60, 30, 24], 0))
        g2.add(self.folder_row('Recordings folder', 'recordDir', f'{HOME}/Videos/JCloudPlay', dlg))
        g2.add(self.folder_row('Screenshots folder', 'screenshotDir', f'{HOME}/Pictures/JCloudPlay', dlg))

        g5 = Adw.PreferencesGroup(title='Playtime', description='Counted while a stream is live. Stored in playtime.jsonl next to settings.json.')
        page.add(g5)
        g5.add(Adw.ActionRow(title='Total', subtitle=self.playtime_text()))

        g4 = Adw.PreferencesGroup(title='App menu', description='Games listed here can be started from the system launcher. Ctrl+M toggles the selected game.')
        page.add(g4)
        menu_row = Adw.ActionRow(title='Game entries', subtitle=self.entries_text())
        add_fav = Gtk.Button(label='Add favourites', valign=Gtk.Align.CENTER, tooltip_text='Add every favourite game')
        rm_all = Gtk.Button(label='Remove all', valign=Gtk.Align.CENTER, tooltip_text='Remove every game entry made by JioCloudPlay')

        def on_add_fav(_b):
            favs = [g for g in self.store if g.id in self.fav and g.id not in self.entry_ids]
            for g in favs:
                self.set_entry(g, True)
            menu_row.set_subtitle(f'Adding {len(favs)} games...' if favs else 'No favourites to add')

        def on_rm_all(_b):
            for gid in list(self.entry_ids):
                g = next((x for x in self.store if x.id == gid), None)
                if g:
                    self.set_entry(g, False)
                else:
                    entries.remove_entry(gid)
                    self.entry_ids.discard(gid)
            menu_row.set_subtitle('Removing...')

        add_fav.connect('clicked', on_add_fav)
        rm_all.connect('clicked', on_rm_all)
        menu_row.add_suffix(add_fav)
        menu_row.add_suffix(rm_all)
        g4.add(menu_row)

        g3 = Adw.PreferencesGroup(title='Launcher')
        page.add(g3)
        cache_row = Adw.ActionRow(title='Cover art cache', subtitle=self.cache_size_text())
        clear = Gtk.Button(label='Clear', valign=Gtk.Align.CENTER)

        def on_clear(_b):
            for d in (ART_DIR, THUMB_DIR):
                for f in (os.listdir(d) if os.path.isdir(d) else []):
                    try:
                        os.remove(f'{d}/{f}')
                    except OSError:
                        pass
            self.tex_cache.clear()
            cache_row.set_subtitle(self.cache_size_text())
            self.toast('Cover cache cleared. Covers download again as you scroll.')

        clear.connect('clicked', on_clear)
        cache_row.add_suffix(clear)
        g3.add(cache_row)
        self.settings_dlg = dlg
        dlg.present(self.win)

    def entries_text(self):
        n = len(self.entry_ids)
        return f'{n} game{"" if n == 1 else "s"} in the app menu'

    def cache_size_text(self):
        try:
            files = os.listdir(ART_DIR)
            total = sum(os.path.getsize(f'{ART_DIR}/{f}') for f in files)
            if os.path.isdir(THUMB_DIR):
                total += sum(os.path.getsize(f'{THUMB_DIR}/{f}') for f in os.listdir(THUMB_DIR))
            return f'{len(files)} covers, {total / 1e6:.1f} MB'
        except OSError:
            return 'Empty'

    def folder_row(self, title, key, default, parent):
        row = Adw.EntryRow(title=f'{title} (blank = {default.replace(HOME, "~")})', show_apply_button=True)
        row.set_text(self.settings[key])
        row.connect('apply', lambda r: self.set_setting(key, r.get_text().strip()))
        pick = Gtk.Button(icon_name='folder-open-symbolic', valign=Gtk.Align.CENTER, css_classes=['flat'],
                          tooltip_text='Choose a folder')

        def chosen(dialog, res):
            try:
                folder = dialog.select_folder_finish(res)
            except GLib.Error:
                return
            if folder and folder.get_path():
                row.set_text(folder.get_path())
                self.set_setting(key, folder.get_path())

        def on_pick(_b):
            fd = Gtk.FileDialog(title=title)
            fd.select_folder(self.win, None, chosen)

        pick.connect('clicked', on_pick)
        row.add_suffix(pick)
        return row

    def set_setting(self, key, value):
        self.settings[key] = value
        self.save_settings()

    # ---------- logs ----------
    def new_log(self, tag):
        stamp = time.strftime('%Y%m%d-%H%M%S')
        path = f'{LOGS_DIR}/{stamp}-{tag}.log'
        f = open(path, 'ab')
        files = sorted(os.listdir(LOGS_DIR))
        for old in files[:-KEEP_LOGS]:
            try:
                os.remove(f'{LOGS_DIR}/{old}')
            except OSError:
                pass
        return f

    def log_label(self, fname):
        tag = fname[:-4].split('-', 2)[2]
        day = time.strftime('%d %b', time.strptime(fname[:8], '%Y%m%d'))
        hm = f'{fname[9:11]}:{fname[11:13]}:{fname[13:15]}'
        if tag.startswith('game-'):
            gid = tag[5:]
            name = next((self.store.get_item(i).name for i in range(self.store.get_n_items())
                         if str(self.store.get_item(i).id) == gid), f'game {gid}')
            what = name
        else:
            what = {'login': 'Login window', 'catalog': 'Catalog refresh'}.get(tag, tag)
        return f'{day} {hm}  {what}'

    def show_logs(self):
        if getattr(self, 'logwin', None):
            self.logwin.present()
            return
        def list_logs():
            return sorted((f for f in os.listdir(LOGS_DIR) if f.endswith('.log')), reverse=True)

        files = list_logs()
        w = self.logwin = Adw.Window(title='Logs', transient_for=self.win, default_width=980, default_height=620)
        w.connect('close-request', lambda *_: (setattr(self, 'logwin', None), False)[1])
        tv = Adw.ToolbarView()
        w.set_content(tv)
        hb = Adw.HeaderBar()
        tv.add_top_bar(hb)
        names = [self.log_label(f) for f in files] or ['No logs yet']
        dd = Gtk.DropDown.new_from_strings(names)
        hb.set_title_widget(dd)
        errs = Gtk.ToggleButton(label='Errors only', tooltip_text='Show only errors and warnings')
        copy = Gtk.Button(icon_name='edit-copy-symbolic', tooltip_text='Copy the shown text')
        folder = Gtk.Button(icon_name='folder-open-symbolic', tooltip_text='Open logs folder')
        hb.pack_start(errs)
        hb.pack_end(folder)
        hb.pack_end(copy)
        view = Gtk.TextView(editable=False, cursor_visible=False, monospace=True, wrap_mode=Gtk.WrapMode.WORD_CHAR,
                            top_margin=8, bottom_margin=8, left_margin=10, right_margin=10)
        sw = Gtk.ScrolledWindow(child=view, vexpand=True)
        tv.set_content(sw)
        st = {'file': files[0] if files else None, 'size': -1, 'errs': False, 'files': files}

        def rescan():
            new = list_logs()
            if new == st['files']:
                return False
            was_newest = (not st['files']) or st['file'] == st['files'][0]
            st['files'] = new
            dd.handler_block(dd_id)
            dd.set_model(Gtk.StringList.new([self.log_label(f) for f in new] or ['No logs yet']))
            if new:
                keep = 0 if was_newest else (new.index(st['file']) if st['file'] in new else 0)
                dd.set_selected(keep)
                st['file'] = new[keep]
            dd.handler_unblock(dd_id)
            return True

        def render(force=False):
            if rescan():
                force = True
            if not st['file']:
                return True
            path = f"{LOGS_DIR}/{st['file']}"
            try:
                size = os.path.getsize(path)
            except OSError:
                return True
            if size == st['size'] and not force:
                return True
            st['size'] = size
            with open(path, errors='replace') as fh:
                text = fh.read()[-400000:]
            if st['errs']:
                keys = ('[error]', '[warn', 'error', 'uncaught', 'failed', 'exception')
                text = '\n'.join(ln for ln in text.splitlines() if any(k in ln.lower() for k in keys))
            adj = sw.get_vadjustment()
            at_bottom = adj.get_value() >= adj.get_upper() - adj.get_page_size() - 40
            view.get_buffer().set_text(text)
            if at_bottom or force:
                GLib.idle_add(lambda: adj.set_value(adj.get_upper()) and False)
            return True

        def pick(*_):
            i = dd.get_selected()
            if st['files'] and i < len(st['files']):
                st['file'] = st['files'][i]
                render(True)

        def toggle(b):
            st['errs'] = b.get_active()
            render(True)

        def do_copy(*_):
            buf = view.get_buffer()
            txt = buf.get_text(buf.get_start_iter(), buf.get_end_iter(), False)
            Gdk.Display.get_default().get_clipboard().set(txt)
            self.toast('Log copied')

        dd_id = dd.connect('notify::selected', pick)
        errs.connect('toggled', toggle)
        copy.connect('clicked', do_copy)
        folder.connect('clicked', lambda *_: self.open_dir(LOGS_DIR))
        tid = GLib.timeout_add(1000, render)
        w.connect('destroy', lambda *_: GLib.source_remove(tid) if GLib.MainContext.default().find_source_by_id(tid) else None)
        render(True)
        w.present()

    # ---------- misc ----------
    def toast(self, text):
        self.toasts.add_toast(Adw.Toast(title=text, timeout=4))

    def save_state(self):
        tmp = STATE_FILE + '.tmp'
        with open(tmp, 'w') as f:
            json.dump({'favorites': sorted(self.fav), 'recent': self.recent}, f)
        os.replace(tmp, STATE_FILE)


def entries_cli(argv):
    """No-window commands for the app menu entries. Returns an exit code, or None to open the launcher."""
    flags = ('--add-entry', '--remove-entry', '--list-entries', '--refresh-entries', '--playtime')
    cmd = next((a for a in argv[1:] if a in flags), None)
    if cmd is None:
        return None
    games = {int(g['id']): g for g in (load_json(CATALOG, None) or {}).get('games', [])}
    if cmd == '--playtime':
        totals = load_playtime()
        if not totals:
            print('nothing recorded yet')
        for gid, t in sorted(totals.items(), key=lambda kv: -kv[1]['secs']):
            print(f'{duration_text(t["secs"]):>10}  {t["sessions"]:>3}x  last {ago_text(t["last"]):<12} {games.get(gid, {}).get("name", "game " + str(gid))}')
        print(f'total {duration_text(sum(t["secs"] for t in totals.values()))}')
        return 0
    if cmd == '--list-entries':
        for gid in sorted(entries.installed_ids()):
            print(gid, games.get(gid, {}).get('name', '(not in the catalogue)'))
        return 0
    if cmd == '--refresh-entries':
        dead = {gid for gid, g in games.items() if g.get('unavailable')}
        rewritten, removed = entries.sync(games, APP_DIR, dead)
        print(f'{rewritten} rewritten, {removed} removed')
        return 0
    try:
        gid = int(argv[argv.index(cmd) + 1])
    except (IndexError, ValueError):
        print(f'usage: {cmd} <game id>', file=sys.stderr)
        return 2
    if cmd == '--remove-entry':
        print('removed' if entries.remove_entry(gid) else 'there was no entry')
        return 0
    g = games.get(gid)
    if g is None:
        print(f'game {gid} is not in the catalogue', file=sys.stderr)
        return 1
    if g.get('unavailable'):
        print(f'{g.get("name")} is not available on JioGames Cloud', file=sys.stderr)
        return 1
    print(entries.add_entry(g, APP_DIR))
    return 0


if __name__ == '__main__':
    code = entries_cli(sys.argv)
    sys.exit(Launcher().run(sys.argv[:1]) if code is None else code)
