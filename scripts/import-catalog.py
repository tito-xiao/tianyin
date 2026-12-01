"""Read the source XLSX without modifying it and export the player's catalogue.

Uses only Python's standard library. No network requests or workbook rewriting.
Run with Python 3: python scripts/import-catalog.py [source.xlsx] [public/catalog.json]
"""

from __future__ import annotations

import collections
import datetime as dt
import hashlib
import io
import json
import pathlib
import posixpath
import re
import sys
import tempfile
import urllib.parse
import xml.etree.ElementTree as ET
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
NS = {
    "s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "p": "http://schemas.openxmlformats.org/package/2006/relationships",
}
BV = re.compile(r"^BV[0-9A-Za-z]{10}$")
VIDEO_PATH = re.compile(r"^/video/(BV[0-9A-Za-z]{10}|av[1-9][0-9]{0,15})(?:/|$)", re.I)
BILI_HOSTS = {"bilibili.com", "www.bilibili.com", "m.bilibili.com", "player.bilibili.com"}


def column_number(value):
    number = 0
    for char in value:
        number = number * 26 + ord(char.upper()) - 64
    return number


def cell_position(reference):
    match = re.fullmatch(r"([A-Z]+)([0-9]+)", reference.split(":")[0].replace("$", ""))
    return (column_number(match[1]), int(match[2]))


def typed_value(cell, strings):
    value = cell.find("s:v", NS)
    kind = cell.get("t")
    if kind == "s":
        return strings[int(value.text)] if value is not None else ""
    if kind == "inlineStr":
        return "".join(t.text or "" for t in cell.findall("s:is//s:t", NS))
    if value is None or value.text is None:
        return ""
    if kind in {"str", "e", "d"}:
        return value.text
    if kind == "b":
        return value.text == "1"
    try:
        number = float(value.text)
        return int(number) if number.is_integer() else number
    except ValueError:
        return value.text


def string(value):
    return str(value).strip() if value is not None else ""


def unique_append(target, value):
    if value not in (None, "") and value not in target:
        target.append(value)


def date_value(value, date_1904=False):
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        epoch = dt.datetime(1904, 1, 1) if date_1904 else dt.datetime(1899, 12, 30)
        return (epoch + dt.timedelta(days=value)).date().isoformat()
    return string(value)


def normalize_link(value):
    """Parse an explicit video URL; never guess IDs inside a foreign URL."""
    text = string(value)
    if not text:
        return None
    if BV.fullmatch(text):
        return {"bvid": text, "aid": None, "page": 1, "url": f"https://www.bilibili.com/video/{text}/?p=1"}
    if re.fullmatch(r"av[1-9][0-9]{0,15}", text, re.I):
        key = "av" + text[2:]
        return {"bvid": None, "aid": int(text[2:]), "page": 1, "url": f"https://www.bilibili.com/video/{key}/?p=1"}
    match = re.search(r"https?://[^\s<>\"“”]+", text, re.I)
    if not match:
        return None
    candidate = match[0].rstrip(").,，。；;！!？?】）")
    try:
        url = urllib.parse.urlsplit(candidate)
        if url.scheme not in {"http", "https"} or url.hostname not in BILI_HOSTS or url.username or url.password or url.port:
            return None
    except ValueError:
        return None
    query = urllib.parse.parse_qs(url.query)
    path_match = VIDEO_PATH.match(url.path)
    key = path_match[1] if path_match else (query.get("bvid", [None])[0])
    if not key and url.hostname == "player.bilibili.com":
        aid = query.get("aid", [None])[0]
        key = "av" + aid if aid and re.fullmatch(r"[1-9][0-9]{0,15}", aid) else None
    if not key:
        return None
    if key[:2].lower() == "bv":
        key = "BV" + key[2:]
        if not BV.fullmatch(key):
            return None
        bvid, aid = key, None
    elif re.fullmatch(r"av[1-9][0-9]{0,15}", key, re.I):
        key = "av" + key[2:]
        bvid, aid = None, int(key[2:])
    else:
        return None
    page_text = query.get("p", ["1"])[0]
    if not re.fullmatch(r"[0-9]{1,5}", page_text) or not 1 <= int(page_text) <= 10000:
        return None
    page = int(page_text)
    return {"bvid": bvid, "aid": aid, "page": page, "url": f"https://www.bilibili.com/video/{key}/?p={page}"}


def read_sheets(source):
    with zipfile.ZipFile(source) as archive:
        shared = []
        if "xl/sharedStrings.xml" in archive.namelist():
            shared = ["".join(t.text or "" for t in item.findall(".//s:t", NS))
                      for item in ET.fromstring(archive.read("xl/sharedStrings.xml")).findall("s:si", NS)]
        workbook = ET.fromstring(archive.read("xl/workbook.xml"))
        properties = workbook.find("s:workbookPr", NS)
        date_1904 = properties is not None and properties.get("date1904") in {"1", "true"}
        rels = {item.get("Id"): item.get("Target") for item in
                ET.fromstring(archive.read("xl/_rels/workbook.xml.rels")).findall("p:Relationship", NS)}
        for sheet in workbook.findall("s:sheets/s:sheet", NS):
            target = rels[sheet.get("{" + NS["r"] + "}id")]
            path = target.lstrip("/") if target.startswith("/") else posixpath.normpath("xl/" + target)
            xml = ET.fromstring(archive.read(path))
            rows, cells, formulas = {}, {}, {}
            for row in xml.findall("s:sheetData/s:row", NS):
                row_number = int(row.get("r"))
                values = {}
                for cell in row.findall("s:c", NS):
                    reference = cell.get("r")
                    col, _ = cell_position(reference)
                    value = typed_value(cell, shared)
                    values[col] = value
                    cells[reference] = value
                    formula = cell.find("s:f", NS)
                    if formula is not None:
                        formulas[reference] = formula.text or ""
                rows[row_number] = values
            inherited = {}
            for merged in xml.findall("s:mergeCells/s:mergeCell", NS):
                span = merged.get("ref")
                start, end = span.split(":") if ":" in span else (span, span)
                c1, r1 = cell_position(start)
                c2, r2 = cell_position(end)
                # Only vertical inheritance inside one field. Horizontal group titles are handled separately.
                if c1 == c2 and r2 > r1:
                    value = cells.get(start, "")
                    for number in range(r1 + 1, r2 + 1):
                        inherited[(number, c1)] = {"value": value, "from": start, "range": span}
            relationships = {}
            rel_path = posixpath.dirname(path) + "/_rels/" + posixpath.basename(path) + ".rels"
            if rel_path in archive.namelist():
                relationships = {item.get("Id"): item.get("Target") for item in
                                 ET.fromstring(archive.read(rel_path)).findall("p:Relationship", NS)}
            links = {}
            for link in xml.findall("s:hyperlinks/s:hyperlink", NS):
                target = relationships.get(link.get("{" + NS["r"] + "}id"))
                if target:
                    links[link.get("ref")] = target
            yield {"name": sheet.get("name"), "rows": rows, "cells": cells, "inherited": inherited,
                   "hyperlinks": links, "formulas": formulas, "date1904": date_1904}


def build_catalog(source, contents=None):
    if contents is None:
        contents = source.read_bytes()
    by_id = {}
    issues, sheets, sections = [], [], []
    total_rows = 0
    for sheet in read_sheets(io.BytesIO(contents)):
        name = sheet["name"]
        headers = {}
        group = ""
        source_rows, playable_rows, ids = 0, 0, set()
        named_rows = 0
        for row_number, row in sheet["rows"].items():
            values = [value for value in row.values() if value not in (None, "")]
            if "曲名" in values and "序号" in values:
                headers = {col: string(value) for col, value in row.items() if string(value)}
                continue
            if not headers:
                # A merged section label may precede the first header row.
                if name in {"系列", "翻唱"} and len(values) == 1 and isinstance(values[0], str):
                    group = values[0]
                    sections.append({"sheet": name, "row": row_number, "name": group})
                continue
            # The template contains numbered empty slots, not song records.
            if name == "模板":
                continue
            if len(values) == 1 and row.get(1) and isinstance(row[1], str) and not row[1].isdigit():
                group = row[1]
                if name in {"系列", "翻唱"}:
                    sections.append({"sheet": name, "row": row_number, "name": group})
                continue
            raw_fields = {header: row.get(col, "") for col, header in headers.items()}
            fields = dict(raw_fields)
            merged_sources = {}
            for col, header in headers.items():
                merged = sheet["inherited"].get((row_number, col))
                if fields[header] in (None, "") and merged and merged["value"] not in (None, ""):
                    fields[header] = merged["value"]
                    merged_sources[header] = {"cell": merged["from"], "range": merged["range"]}
            title = string(fields.get("曲名"))
            # Author-only merged placeholders (e.g. 黑白系列) are not songs.
            if not title and not string(fields.get("链接")):
                continue
            source_rows += 1
            named_rows += bool(title)
            total_rows += 1
            if "时间" in fields:
                fields["时间"] = date_value(fields["时间"], sheet["date1904"])
            main_col = next((col for col, header in headers.items() if header == "链接"), None)
            main_ref = next((ref for ref in sheet["cells"] if cell_position(ref) == (main_col, row_number)), None)
            raw_main_link = string(fields.get("链接"))
            link = normalize_link(raw_main_link)
            if not link and main_ref and main_ref in sheet["hyperlinks"]:
                link = normalize_link(sheet["hyperlinks"][main_ref])
            entry = {"sheet": name, "row": row_number, "fields": fields, "rawFields": raw_fields}
            if merged_sources:
                entry["mergedFrom"] = merged_sources
            if group:
                entry["section"] = group
            relevant_hyperlinks = {ref: target for ref, target in sheet["hyperlinks"].items()
                                   if cell_position(ref)[1] == row_number}
            if relevant_hyperlinks:
                entry["hyperlinks"] = relevant_hyperlinks
            relevant_formulas = {ref: formula for ref, formula in sheet["formulas"].items()
                                 if cell_position(ref)[1] == row_number}
            if relevant_formulas:
                entry["formulas"] = relevant_formulas
            if not link:
                issues.append({**entry, "title": title, "entries": [entry],
                               "reason": "缺少视频链接" if not raw_main_link else "仅有非哔哩哔哩视频链接，暂不支持播放"})
                continue
            key = f"{link['bvid'] or 'av' + str(link['aid'])}-{link['page']}"
            entry["links"] = [link["url"]]
            playable_rows += 1
            ids.add(key)
            if key not in by_id:
                by_id[key] = {
                    "id": key, "bvid": link["bvid"], "aid": link["aid"], "page": link["page"],
                    "title": title or (link["bvid"] or "av" + str(link["aid"])),
                    "artist": string(fields.get("作者")), "duration": 0, "mode": "embed", "audioUrl": None,
                    "cover": "", "sourceUrl": link["url"],
                    "catalog": {"songTitle": title, "sourceIndex": total_rows, "authors": [], "voicebanks": [], "singers": [], "dates": [],
                                "years": [], "collections": [], "series": [], "originalArtists": [], "originalUrls": [],
                                "notes": [], "fileFlags": [], "aliases": [], "sheetYears": [], "entries": []},
                }
            track = by_id[key]
            catalog = track["catalog"]
            if not track["artist"] and fields.get("作者"):
                track["artist"] = string(fields["作者"])
            if title != catalog["songTitle"]:
                unique_append(catalog["aliases"], title)
            for source_field, destination in [("作者", "authors"), ("声库", "voicebanks"), ("演唱", "singers"),
                                               ("时间", "dates"), ("原唱", "originalArtists"), ("备注", "notes"),
                                               ("文件", "fileFlags")]:
                unique_append(catalog[destination], string(fields.get(source_field)))
            date = string(fields.get("时间"))
            if re.match(r"^(19|20)[0-9]{2}(?:[-/.]|$)", date):
                unique_append(catalog["years"], int(date[:4]))
            if re.fullmatch(r"(?:19|20)[0-9]{2}", name):
                unique_append(catalog["sheetYears"], int(name))
            unique_append(catalog["collections"], name)
            if group and name in {"系列", "翻唱"}:
                unique_append(catalog["series"], group)
            original = normalize_link(fields.get("原链接"))
            if original:
                unique_append(catalog["originalUrls"], original["url"])
            catalog["entries"].append(entry)
        sheets.append({"name": name, "count": playable_rows, "uniqueCount": len(ids),
                       "rowCount": source_rows, "namedRows": named_rows})

    tracks = list(by_id.values())
    # The user's year worksheets contain Luo Tianyi songs. Add this display
    # metadata without changing the workbook or its original source-row fields.
    for track in tracks:
        catalog = track["catalog"]
        if any(2012 <= year <= 2026 for year in catalog["sheetYears"]) and not any(
                "洛天依" in singer for singer in catalog["singers"]):
            unique_append(catalog["singers"], "洛天依")
    valid_count = sum(len(track["catalog"]["entries"]) for track in tracks)
    assert total_rows == valid_count + len(issues)
    return {
        "version": hashlib.sha256(contents).hexdigest(), "sourceFile": source.name,
        "stats": {"sheetCount": len(sheets), "populatedSheetCount": sum(sheet["rowCount"] > 0 for sheet in sheets),
                  "rowCount": total_rows, "validRowCount": valid_count, "uniqueCount": len(tracks),
                  "duplicateCount": valid_count - len(tracks), "issueCount": len(issues),
                  "bvidCount": sum(bool(track["bvid"]) for track in tracks),
                  "aidCount": sum(bool(track["aid"]) and not track["bvid"] for track in tracks),
                  "mergedCellInheritedCount": sum(len(entry.get("mergedFrom", {})) for track in tracks for entry in track["catalog"]["entries"])},
        "sheets": sheets, "sections": sections, "tracks": tracks, "issues": issues,
    }


def import_report(catalog, cover_dir):
    stats = catalog["stats"]
    lines = ["在线曲库导入记录", "", f"来源文件　{catalog['sourceFile']}",
             f"歌曲记录　{stats['rowCount']} 条", f"可用 B 站链接　{stats['validRowCount']} 条",
             f"导入视频　{stats['uniqueCount']} 个", f"重复已合并　{stats['duplicateCount']} 条",
             f"待补链接　{stats['issueCount']} 条", "", "待补链接"]
    for issue in catalog["issues"]:
        lines.append(f"{issue['sheet']} 工作表第 {issue['row']} 行　《{issue['title']}》　{issue['reason']}")
        for label, value in issue["fields"].items():
            if label != "曲名" and value not in (None, ""):
                lines.append(f"    {label}　{value}")
    if not catalog["issues"]:
        lines.append("无")

    lines.extend(["", "重复合并明细"])
    for track in catalog["tracks"]:
        entries = track["catalog"]["entries"]
        if len(entries) > 1:
            rows = "、".join(f"{entry['sheet']} 第 {entry['row']} 行" for entry in entries)
            lines.append(f"《{track['title']}》　{rows}")
    if not stats["duplicateCount"]:
        lines.append("无")

    lines.extend(["", "生成记录时的封面缓存"])
    try:
        index = json.loads((cover_dir / "index.json").read_text(encoding="utf-8"))
        statuses = {entry["id"]: entry for entry in index["entries"]}
    except (OSError, ValueError, KeyError, TypeError):
        statuses = {}
    videos = {track["bvid"] or f"av{track['aid']}": track["title"] for track in catalog["tracks"]}
    ready = 0
    failures = []
    for video, title in videos.items():
        entry = statuses.get(video, {})
        if entry.get("status") == "failed":
            failures.append(f"《{title}》　{entry.get('error') or '暂时无法获取封面'}")
        elif entry.get("status") == "ready":
            try:
                if (cover_dir / f"{video}.image").stat().st_size == entry.get("size"):
                    ready += 1
            except OSError:
                pass
    lines.append(f"已缓存　{ready} / {len(videos)} 张")
    lines.append(f"暂不可用　{len(failures)} 张")
    lines.extend(failures)
    return "\n".join(lines) + "\n"


def write_if_changed(path, content, encoding="utf-8"):
    if path.exists() and path.read_text(encoding=encoding) == content:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        pending = pathlib.Path(temp.name)
    try:
        pending.write_text(content, encoding=encoding)
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def main():
    source = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "曲库.xlsx"
    output = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "public" / "catalog.json"
    before = source.read_bytes()
    catalog = build_catalog(source, before)
    report_dir = ROOT if output.resolve() == ROOT / "public" / "catalog.json" else output.parent
    report_path = report_dir / "曲库导入记录.txt"
    report = import_report(catalog, ROOT / "cache" / "covers")
    if source.read_bytes() != before:
        raise RuntimeError("工作簿正在保存，请重试。")
    write_if_changed(report_path, report, "utf-8-sig")
    write_if_changed(output, json.dumps(catalog, ensure_ascii=False, indent=2) + "\n")
    summary = {"output": str(output), "report": str(report_path), "stats": catalog["stats"],
               "sheets": [{"name": sheet["name"], "count": sheet["count"]} for sheet in catalog["sheets"]],
               "issues": [{"sheet": issue["sheet"], "row": issue["row"], "title": issue["title"], "reason": issue["reason"]}
                          for issue in catalog["issues"]]}
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
