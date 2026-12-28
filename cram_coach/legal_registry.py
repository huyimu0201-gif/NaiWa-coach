"""Read public registry records. The network boundary accepts no course or page object."""

from datetime import date, datetime, timedelta, timezone
from html import unescape
from http.client import HTTPException
from io import BytesIO
import json
from queue import Queue, Empty
import re
from threading import BoundedSemaphore, Thread
from time import monotonic
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from xml.etree import ElementTree
from zipfile import ZipFile, BadZipFile

NPC = "https://flk.npc.gov.cn"
SAMR = "https://openstd.samr.gov.cn/bzgk/std"
_DOC_HOST = "flkoss.obs-bj2.cucloud.cn"
_TIMEOUT = 10
_MAX_DOWNLOAD = 3 * 1024 * 1024
_REQUEST_SLOTS = BoundedSemaphore(4)
_TITLE = r"[\u3400-\u9fff]{1,54}(?:法典|法|条例|规定|办法|规则|细则|通则|解释)"
_STANDARD = r"GB(?:/T|/Z)? [0-9]{1,6}(?:\.[0-9]{1,4})?"
_NUMBER = r"(?:[零〇一二三四五六七八九十百千两]{1,12}|[0-9]{1,5})"
ARTICLE = re.compile(rf"第\s*({_NUMBER})\s*条(?:之({_NUMBER}))?")
_FAILURES = (
    OSError,
    HTTPException,
    ValueError,
    KeyError,
    TypeError,
    IndexError,
    AttributeError,
    BadZipFile,
    ElementTree.ParseError,
    RecursionError,
    RuntimeError,
)


def _number(raw):
    if raw.isdecimal():
        return int(raw)
    raw = raw.replace("两", "二").replace("〇", "零")
    if not re.search("[十百千]", raw):
        return int("".join(str("零一二三四五六七八九".index(char)) for char in raw))
    total = digit = 0
    for char in raw:
        if char in "十百千":
            total += (digit or 1) * {"十": 10, "百": 100, "千": 1000}[char]
            digit = 0
        else:
            digit = "零一二三四五六七八九".index(char)
    return total + digit


def article_number(match):
    num, suffix = match.groups()
    return f"第{_number(num)}条" + (f"之{_number(suffix)}" if suffix else "")


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def _read(url, deadline, payload=None):
    # Reject even a registry-issued redirect. Only the explicit, signed download
    # host may receive the public document identifier returned by the NPC.
    parts = urlsplit(url)
    if parts.scheme != "https" or parts.netloc not in {
        "flk.npc.gov.cn",
        "openstd.samr.gov.cn",
        _DOC_HOST,
    }:
        raise ValueError("Untrusted registry response")
    remaining = deadline - monotonic()
    if remaining <= 0:
        raise TimeoutError
    headers = {"User-Agent": "NaiWaCoach-LawCheck/1"}
    if parts.hostname == "flk.npc.gov.cn":
        headers["Referer"] = NPC + "/"
    data = None
    if payload:
        data = json.dumps(payload, ensure_ascii=False).encode()
        headers["Content-Type"] = "application/json;charset=utf-8"
    req = Request(url, data, headers)
    with build_opener(_NoRedirect()).open(req, timeout=min(4, remaining)) as response:
        result = response.read(_MAX_DOWNLOAD + 1)
    if len(result) > _MAX_DOWNLOAD:
        raise ValueError("Registry response too large")
    return result


def _clean(value):
    return unescape(re.sub("<[^>]*>", "", value)).strip()


def _article_text(document, article):
    # Never extract files, follow relationships or execute anything from a DOCX.
    with ZipFile(BytesIO(document)) as archive:
        info = archive.getinfo("word/document.xml")
        if info.file_size > 10 * 1024 * 1024:
            raise ValueError("Public document too large")
        xml = archive.read(info)
    if b"<!DOCTYPE" in xml or b"<!ENTITY" in xml:
        raise ValueError("Unexpected XML")
    root = ElementTree.fromstring(xml)
    found = []
    for p in root.findall(".//{*}p"):
        line = "".join(t.text or "" for t in p.findall(".//{*}t")).strip()
        if not line:
            continue
        marker = ARTICLE.match(line)
        if marker:
            if found:
                break
            if article_number(marker) == article:
                found.append(line)
        elif found:
            if re.match(rf"第{_NUMBER}[章节编]|附[件录]", line):
                break
            found.append(line)
    text = "\n".join(found)
    return text if found and not ARTICLE.fullmatch(text) and len(text) <= 6000 else ""


def _date(value):
    return date.fromisoformat(value[:10]).isoformat()


def _today():
    return datetime.now(timezone(timedelta(hours=8))).date().isoformat()


def _npc(title, article, deadline):
    query = dict(
        searchRange=1,
        searchType=1,
        sxrq=[],
        gbrq=[],
        sxx=[],
        gbrqYear=[],
        flfgCodeId=[],
        zdjgCodeId=[],
        searchContent=title,
        pageNum=1,
        pageSize=30,
        orderByParam={"order": "-1", "sort": ""},
    )
    data = json.loads(_read(NPC + "/law-search/search/list", deadline, query))
    # Ignore related decisions and local namesakes. A search hit alone cannot
    # establish either current validity or repeal.
    rows = [
        row
        for row in data["rows"]
        if _clean(row["title"]) in {title, "中华人民共和国" + title}
        and re.fullmatch("[0-9a-fA-F]{32}", row["bbbs"])
    ]
    today = _today()
    current = [
        row
        for row in rows
        if str(row.get("sxx")) == "3"
        and row.get("sxrq")
        and _date(row["sxrq"]) <= today
    ]
    if current:
        row = max(current, key=lambda item: item["sxrq"])
        status = "current"
    elif rows and all(str(r.get("sxx")) == "1" for r in rows):
        row = max(rows, key=lambda item: item["gbrq"])
        status = "repealed"
    else:
        return None
    doc_id = row["bbbs"]
    official = _clean(row["title"])
    result = dict(
        status=status,
        full_title=official,
        published=_date(row["gbrq"]),
        effective_date=_date(row["sxrq"]) if status == "current" else "",
        source_url=f"{NPC}/detail?title={quote(official)}&id={doc_id}",
        latest_text="",
    )
    if article and status == "current":
        url = f"{NPC}/law-search/download/pc?format=docx&bbbs={doc_id}&fileId="
        try:
            signed = json.loads(_read(url, deadline))["data"]["url"]
            if urlsplit(signed).netloc == _DOC_HOST and urlsplit(signed).path.endswith(
                ".docx"
            ):
                result["latest_text"] = _article_text(_read(signed, deadline), article)
        except _FAILURES:
            # Status can be checked even when a scan has no machine-readable text.
            pass
    return result


def _standard(title, deadline):
    number = title.split()[1]
    path = "/std_list?p.p1=0&p.p90=circulation_date&p.p91=desc&p.p2=" + number
    page = _read(SAMR + path, deadline).decode()
    records = []
    for row in re.findall(r"<tr\b[^>]*>(.*?)</tr>", page, flags=re.S | re.I):
        cells = [
            _clean(x) for x in re.findall(r"<td\b[^>]*>(.*?)</td>", row, re.S | re.I)
        ]
        ident = re.search(r"""showInfo\(['"]([a-fA-F0-9]{32})['"]\)""", row)
        if (
            not ident
            or len(cells) < 9
            or not re.fullmatch(re.escape(title) + r"-\d{4}", cells[1])
        ):
            continue
        if cells[6] not in ("现行", "已废止", "废止", "被代替"):
            continue
        valid = cells[6] == "现行"
        if valid and _date(cells[8]) > _today():
            continue
        records.append(
            dict(
                status="current" if valid else "repealed",
                full_title=cells[1] + " " + cells[4][:150],
                published=_date(cells[7]),
                effective_date=_date(cells[8]) if valid else "",
                source_url=SAMR + "/newGbInfo?hcno=" + ident[1],
                latest_text="",
            )
        )
    # The official search discloses bibliographic data. Never invent the body
    # of a standard, or substitute its title for an article.
    return max(
        records, key=lambda r: (r["status"] == "current", r["published"]), default=None
    )


def verify(title, article=""):
    """Look up one explicitly previewed citation, under a wall-clock deadline.

    Only a title or standard number goes to the registry. Article selection and
    edition comparison happen locally. DNS and slow trickle responses are bounded
    for the caller as well as individual requests.
    """
    standard = re.fullmatch(_STANDARD, title)
    match = ARTICLE.fullmatch(article)
    if (not standard and not re.fullmatch(_TITLE, title)) or (article and not match):
        raise ValueError("Invalid citation")
    if match:
        article = article_number(match)
    response = Queue(maxsize=1)
    deadline = monotonic() + _TIMEOUT

    def lookup():
        try:
            result = (
                _standard(title, deadline)
                if standard
                else _npc(title, article, deadline)
            )
        except _FAILURES:
            result = None
        finally:
            _REQUEST_SLOTS.release()
        response.put(result)

    if not _REQUEST_SLOTS.acquire(blocking=False):
        return None
    try:
        Thread(target=lookup, daemon=True).start()
    except RuntimeError:
        _REQUEST_SLOTS.release()
        return None
    try:
        return response.get(timeout=_TIMEOUT)
    except Empty:
        return None
