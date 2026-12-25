"""App menu entries: one .desktop file (and icon) per game, so a game can be started from the
system launcher without opening the JioCloudPlay launcher.

Every file we write carries `X-JCloudPlay-Game=<id>`, and we only ever list, rewrite or delete files
that have it. Nothing else in the applications folder is touched.
"""
import os
import re
import subprocess
import urllib.request

import gi

gi.require_version('GdkPixbuf', '2.0')
from gi.repository import GdkPixbuf, GLib  # noqa: E402

HOME = os.path.expanduser('~')
DATA_HOME = os.environ.get('XDG_DATA_HOME', f'{HOME}/.local/share')
CACHE = os.path.join(os.environ.get('XDG_CACHE_HOME', f'{HOME}/.cache'), 'jcloudplay')
APPS_DIR = os.environ.get('JCP_APPS_DIR', f'{DATA_HOME}/applications')
ICON_DIR = os.environ.get('JCP_ICON_DIR', f'{DATA_HOME}/icons/hicolor/256x256/apps')
ART_DIR = f'{CACHE}/art'
PREFIX = 'jcloudplay-game-'
MARK = 'X-JCloudPlay-Game'
ICON_PX = 256


def entry_path(gid):
    return f'{APPS_DIR}/{PREFIX}{int(gid)}.desktop'


def icon_name(gid):
    return f'{PREFIX}{int(gid)}'


def icon_path(gid):
    return f'{ICON_DIR}/{icon_name(gid)}.png'


def installed_ids():
    """Ids of the games that have an entry from us."""
    ids = set()
    try:
        names = os.listdir(APPS_DIR)
    except OSError:
        return ids
    for n in names:
        m = re.fullmatch(re.escape(PREFIX) + r'(\d+)\.desktop', n)
        if not m:
            continue
        try:
            with open(f'{APPS_DIR}/{n}', encoding='utf-8') as f:
                if f'{MARK}={m.group(1)}' in f.read():
                    ids.add(int(m.group(1)))
        except OSError:
            pass
    return ids


def _value(s):
    """Escape a string value as the Desktop Entry spec wants (no raw newlines or lone backslashes)."""
    return str(s).replace('\\', '\\\\').replace('\n', ' ').replace('\r', ' ').replace('\t', ' ').strip()


def _list_item(s):
    """One item of a ;-separated list: the separator has to be escaped inside the item."""
    return _value(s).replace(';', '\\;')


def _exec_quote(path):
    """Exec field: quote a path that has spaces or special characters, and double any percent sign."""
    path = path.replace('%', '%%')
    if re.fullmatch(r'[A-Za-z0-9_./+-]+', path):
        return path
    return '"' + re.sub(r'(["`$\\])', r'\\\\\1', path) + '"'


def render(game, root, has_icon=True):
    """The text of the .desktop file for one catalogue game (a dict from catalog.json)."""
    gid = int(game['id'])
    start = os.path.join(root, 'scripts', 'start.sh')
    keywords = [x for x in (game.get('category'), game.get('partner'), 'JioGames', 'cloud') if x]
    lines = [
        '[Desktop Entry]',
        'Type=Application',
        f'Name={_value(game.get("name") or "Game " + str(gid))}',
        'Comment=Play on JioGames Cloud',
        f'Exec={_exec_quote(start)} {gid}',
        f'Icon={icon_name(gid) if has_icon else "applications-games"}',
        'Categories=Game;',
        'Keywords=' + ''.join(_list_item(k) + ';' for k in keywords),
        'Terminal=false',
        f'{MARK}={gid}',
    ]
    return '\n'.join(lines) + '\n'


def make_icon(game):
    """Centre-crop the cover to a square PNG. Returns True if the icon is in place."""
    gid = int(game['id'])
    out = icon_path(gid)
    if os.path.exists(out):
        return True
    art = f'{ART_DIR}/{gid}.webp'
    if not os.path.exists(art):
        url = game.get('square') or game.get('banner')
        if not url:
            return False
        try:
            os.makedirs(ART_DIR, exist_ok=True)
            req = urllib.request.Request(url, headers={'User-Agent': 'JioCloudPlay-launcher'})
            with urllib.request.urlopen(req, timeout=15) as r:
                data = r.read()
            with open(art + '.part', 'wb') as f:
                f.write(data)
            os.replace(art + '.part', art)
        except Exception:
            return False
    try:
        pb = GdkPixbuf.Pixbuf.new_from_file(art)
        side = min(pb.get_width(), pb.get_height())
        sq = pb.new_subpixbuf((pb.get_width() - side) // 2, (pb.get_height() - side) // 2, side, side)
        sq = sq.scale_simple(ICON_PX, ICON_PX, GdkPixbuf.InterpType.BILINEAR)
        os.makedirs(ICON_DIR, exist_ok=True)
        sq.savev(out + '.part', 'png', [], [])
        os.replace(out + '.part', out)
        return True
    except (GLib.Error, OSError):
        return False


def _write_if_changed(path, text):
    try:
        with open(path, encoding='utf-8') as f:
            if f.read() == text:
                return False
    except OSError:
        pass
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.part'
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write(text)
    os.replace(tmp, path)
    return True


def refresh_caches():
    """Tell the desktop that the menu and icons changed. Both tools are optional."""
    for cmd in (['update-desktop-database', APPS_DIR], ['gtk4-update-icon-cache', '-q', '-t', f'{DATA_HOME}/icons/hicolor']):
        try:
            subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
        except (OSError, subprocess.SubprocessError):
            pass


def add_entry(game, root, caches=True):
    has_icon = make_icon(game)
    _write_if_changed(entry_path(game['id']), render(game, root, has_icon))
    if caches:
        refresh_caches()
    return entry_path(game['id'])


def remove_entry(gid, caches=True):
    removed = False
    if int(gid) in installed_ids():
        for p in (entry_path(gid), icon_path(gid)):
            try:
                os.remove(p)
                removed = removed or p.endswith('.desktop')
            except OSError:
                pass
    if removed and caches:
        refresh_caches()
    return removed


def sync(games_by_id, root, unavailable=()):
    """Rewrite our entries to match the catalogue (new title, moved repo) and remove the ones whose
    game has left the catalogue or is marked unavailable. Returns (rewritten, removed)."""
    rewritten = removed = 0
    gone = set(unavailable)
    for gid in sorted(installed_ids()):
        g = games_by_id.get(gid)
        if g is None or gid in gone:
            removed += remove_entry(gid, caches=False)
            continue
        has_icon = os.path.exists(icon_path(gid)) or make_icon(g)
        rewritten += _write_if_changed(entry_path(gid), render(g, root, has_icon))
    if rewritten or removed:
        refresh_caches()
    return rewritten, removed
