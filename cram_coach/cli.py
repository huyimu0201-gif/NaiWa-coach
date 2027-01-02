import argparse
import json
import os
import re
import signal
import sys
import threading
import webbrowser
from pathlib import Path
from .db import DEFAULT
from .lan import TLSRequired
from .learn import ACTIONS, TASKS
from .service import anki_package, handle, model
from . import course_lifecycle, mock_exam, srs, time_machine, tutor


class Parser(argparse.ArgumentParser):
    def error(self, message):
        if "--json" in sys.argv[1:]:
            # Do not echo user-supplied arguments into machine logs.
            raise ValueError("Invalid arguments")
        super().error(message)


def parser():
    p = Parser(
        prog="naiwa-coach",
        epilog="Use desktop for Windows WebView2 or --web as an alias for serve.",
    )

    def common(q):
        q.add_argument("--data-dir", type=Path, default=argparse.SUPPRESS)
        q.add_argument("--course", "-c", default=argparse.SUPPRESS)
        q.add_argument("--json", action="store_true", default=argparse.SUPPRESS)

    common(p)
    commands = p.add_subparsers(dest="action", required=True)
    base = (
        "mcp serve desktop demo demo_clear courses setup ingest ingest_preview doctor settings check_update status next submit-intuition "
        "grade confidence variant tag cheatsheet search info issues ask page graph export-anki audio_brief "
        "sync folders tree index coach_mode overview dashboard exam_lock paper_sources paper_split "
        "practice_reveal drill t0_mastery t0_attempt"
    ).split()
    for name in base + sorted(
        ACTIONS
        | TASKS
        | tutor.ACTIONS
        | mock_exam.ACTIONS
        | srs.ACTIONS
        | course_lifecycle.ACTIONS
        | time_machine.ACTIONS
        | {"course_status"}
    ):
        q = commands.add_parser(name, aliases=["plan"] if name == "panorama" else [])
        common(q)
        if name == "backup_health":
            q.add_argument("--retry", action="store_true")
        if name == "snapshot_restore":
            q.add_argument("snapshot_id")
            q.add_argument("--confirm", required=True, action="store_true")
        if name == "course_rename":
            q.add_argument("new_name")
        if name == "course_status":
            q.add_argument("status", choices=("active", "archived"))
            q.add_argument("--term")
        if name == "course_delete":
            q.add_argument("--confirm", required=True, help="Exact course name")
        if name == "course_undo":
            q.add_argument("undo_id")
        if name == "outline_undo":
            q.add_argument("undo_id", type=int, help="Undo ID from an outline publication")
        if name == "placement":
            answers = q.add_mutually_exclusive_group(required=True)
            answers.add_argument(
                "--answer", action="append", type=int, nargs=2, metavar=("ID", "LEVEL"),
                help="Repeat for 1–5 concepts, e.g. --answer 1 2 --answer 3 0",
            )
            answers.add_argument(
                "--answers", type=json.loads,
                help='JSON array of 1–5 answers, e.g. [{"id":1,"assessment":2}]',
            )
        if name in {"export-anki", "audio_brief"}:
            q.add_argument("-o", "--output", type=Path)
        if name == "audio_brief":
            q.add_argument("--source", choices=("course", "today"))
            q.add_argument("--lang", choices=("zh", "en"))
            q.add_argument("--timezone")
            q.add_argument("--format", choices=("txt", "md"))
        if name == "ingest_preview":
            q.add_argument("path")
            q.add_argument("--safe", action="store_true")
        if name == "lesson_start":
            q.add_argument(
                "--template", choices=["stem_formula", "domain_anchor", "cybersec_ops"]
            )
        if name in tutor.ACTIONS:
            if name == "tutor_live":
                target = q.add_mutually_exclusive_group(required=True)
                target.add_argument(
                    "id", type=int, nargs="?", metavar="CONCEPT_ID",
                    help="Open a lesson using the concept ID from outline, e.g. tutor_live 1 --offline",
                )
                target.add_argument("--session-id", type=int, help="Continue an existing lesson")
                q.add_argument(
                    "--intent", default="open",
                    choices=("open", "teach", "ask", "answer", "simplify", "example",
                             "expand", "understood", "hint", "reveal", "next", "retry",
                             "skip", "replay", "bank", "generate", "recall_skip"),
                )
                q.add_argument("--last-turn-id", type=int, help="Most recent turns[].id")
                q.add_argument("--check-id", help="Current live.check.check_id")
                q.add_argument("--scope-id")
                q.add_argument("--message")
                q.add_argument("--timezone")
            elif name in {"tutor_start", "lesson_start"}:
                q.add_argument("id", type=int)
                q.add_argument("--mode", choices=["interactive", "quick_card"])
                q.add_argument("--pages", nargs="+", type=int)
            else:
                q.add_argument("session_id", type=int)
            if name == "tutor_reply":
                q.add_argument("message", nargs="?")
            if name == "tutor_followup":
                q.add_argument("message")
        if name in {"review_queue", "t0_mastery"}:
            q.add_argument("--limit", type=int)
        if name == "drill":
            q.add_argument("--question-id", type=int)
            q.add_argument("--concept-id", type=int)
        if name == "t0_attempt":
            q.add_argument("qid", type=int)
            q.add_argument("--correct", action=argparse.BooleanOptionalAction)
            q.add_argument("--duration-ms", type=int)
            q.add_argument("--confidence", type=float)
        if name in {"review", "t0_attempt"}:
            q.add_argument("--closed-book", action=argparse.BooleanOptionalAction)
            for flag in ("--used-hint", "--peeked-answer", "--uncertain"):
                q.add_argument(flag, action="store_true", default=None)
        if name == "review":
            q.add_argument("card_id", type=int)
            q.add_argument("--recall-score", type=float)
            q.add_argument("--scope-id")
            q.add_argument("--card-version")
        if name == "practice_reveal":
            q.add_argument("id", type=int)
        if name in {"lesson_start", "tutor_next"}:
            q.add_argument("--tutor-mode", choices=("gated", "speedrun"))
        if name in {
            "practice_reveal",
            "lesson_start",
            "tutor_next",
            "tutor_state",
            "exam_readiness",
            "flashcards",
            "next",
            "status",
            "priority_queue",
            "panorama",
            "overview",
            "dashboard",
            "review_queue",
            "practice",
            "submit-intuition",
            "mock_create",
            "mock_submit",
            "mock_adjudicate",
            "t0_mastery",
            "t0_attempt",
            "drill",
        }:
            q.add_argument("--timezone")
        if name in {"grade", "tutor_reply", "review"}:
            q.add_argument(
                "--mastery-level", type=int, choices=range(6), required=name == "review"
            )
            q.add_argument("--mistake-tag", choices=sorted(srs.MISTAKE_TAGS))
            q.add_argument("--note")
            q.add_argument("--timezone")
            q.add_argument("--day-start", type=int)
            q.add_argument("--duration-ms", type=int)
            q.add_argument("--confidence", type=float)
        if name == "mock_create":
            q.add_argument("--mode", choices=["closed", "open"])
            q.add_argument("--blueprint", type=json.loads)
            q.add_argument("--count", type=int)
            q.add_argument("--duration-min", type=int)
            q.add_argument("--total-points", type=int)
            q.add_argument("--title")
        if name in {"mock_get", "mock_save", "mock_submit", "mock_adjudicate"}:
            q.add_argument("exam_id", type=int)
        if name in {"mock_create", "mock_submit"}:
            q.add_argument("--dual-grade", action=argparse.BooleanOptionalAction)
        if name in {"tutor_reply", "grade", "mock_save"}:
            q.add_argument("--media-id", type=int)
        if name == "mock_adjudicate":
            q.add_argument("item_id", type=int)
            q.add_argument("decision", choices=["primary", "auxiliary", "review"])
            q.add_argument("--revision", type=int)
        if name == "mock_save":
            q.add_argument("item_id", type=int)
            q.add_argument("--student-answer")
            q.add_argument("--revision", type=int)
            q.add_argument("--flagged", action=argparse.BooleanOptionalAction)
            q.add_argument("--guessed", action=argparse.BooleanOptionalAction)
            q.add_argument("--mistake-tag")
        if name == "mock_submit":
            q.add_argument("--tier", choices=["core", "light"])
            q.add_argument("--text-only", action="store_true")
        if name in tutor.ACTIONS | {"mock_create", "mock_submit"}:
            q.add_argument(
                "--offline", action="store_true", help="Use local teaching and grading"
            )
        if name in ("ingest", "setup"):
            q.add_argument("--coach-mode", choices=["strict", "free"])
            q.add_argument("--template")
            q.add_argument("--exam")
            q.add_argument("--mode", choices=["open", "closed"])
            q.add_argument("--weights")
            q.add_argument("--daily-hours", type=float)
        if name == "coach_mode":
            q.add_argument("coach_mode", choices=["strict", "free"], nargs="?")
        if name in ("overview", "priority_queue", "panorama"):
            q.add_argument("--minutes", type=int)
        if name == "priority_queue":
            q.add_argument("--energy", choices=("normal", "minimum", "rescue"))
        if name in {
            "priority_queue",
            "t0_attempt",
            "t0_mastery",
            "drill",
            "panorama",
            "dashboard",
        }:
            q.add_argument("--cram-24h-mode", action="store_true")
        if name in ("ingest", "sync", "index", "paper_split"):
            q.add_argument("--index-mode", choices=["auto", "directory", "ai"])
            q.add_argument("--recognize-scans", action=argparse.BooleanOptionalAction)
            q.add_argument("--offline", action="store_true")
        if name == "paper_split":
            q.add_argument("--file-id", type=int)
            q.add_argument("--answer-file-id", type=int)
        if name in ("ingest", "sync"):
            q.add_argument("--verify-hash", action="store_true")
        if name == "sync":
            q.add_argument("--folder-ids", nargs="+", type=int)
        if name == "ingest":
            q.add_argument("--paper-source", action="store_true")
            q.add_argument("paths", nargs="+")
            q.add_argument(
                "--safe",
                action="store_true",
                default=None,
                help="Only knowledge-base and question-bank text",
            )
        if name in {"serve", "desktop"}:
            q.add_argument(
                "--lan", action="store_true", help="Enable PIN-paired mobile sync over HTTPS (--cert and --key)"
            )
            q.add_argument("--cert", help="Trusted TLS certificate chain (PEM)")
            q.add_argument("--key", help="TLS private key file (PEM)")
            if name == "serve":
                q.add_argument("--no-open", action="store_true")
            q.add_argument("--port", type=int, default=8765 if name == "serve" else None)
            q.add_argument(
                "--demo",
                action="store_true",
                help="Add missing demo courses before serving",
            )
        if name == "cheatsheet":
            q.add_argument("--mode", choices=["open", "closed"])
            q.add_argument("--format", choices=["md", "html"], default="md")
        if name in {"concept", "assess", "mastery", "note", "practice", "page"} | (
            TASKS - {"merge"}
        ):
            q.add_argument(
                "id",
                type=int,
                help="Page ID" if name == "page" else "Concept ID from outline",
            )
        if name == "concept":
            q.add_argument("--archived", action="store_true")
        if name == "panorama":
            q.add_argument(
                "--offset", type=int, default=0, help="Skip this many calendar days"
            )
        if name == "assess":
            q.add_argument("assessment", type=int, choices=range(3))
        if name == "mastery":
            q.add_argument("mastery", type=int, choices=range(4))
        if name == "note":
            q.add_argument("note", nargs="?")
            q.add_argument(
                "--card",
                metavar="FILE",
                help="Read an edited JSON card from FILE or - for stdin",
            )
        if name in TASKS:
            q.add_argument(
                "--offline",
                action="store_true",
                help="Return a fenced prompt without sending it",
            )
        if name == "ask":
            q.add_argument("--offline", action="store_true")
        if name == "concept" or name in TASKS - {"merge"}:
            q.add_argument(
                "--pages",
                nargs="+",
                type=int,
                metavar="ID",
                help="Prioritize related page IDs",
            )
        if name == "grade":
            q.add_argument("answer", nargs="?")
            q.add_argument("--uncertain", action="store_true", default=None)
        if name == "confidence":
            group = q.add_mutually_exclusive_group(required=True)
            group.add_argument("--uncertain", action="store_true")
            group.add_argument("--certain", dest="uncertain", action="store_false")
        arg = {
            "search": "query",
            "submit-intuition": "intuition",
            "tag": "tag",
            "ask": "task",
            "followup": "message",
        }.get(name)
        if arg:
            q.add_argument(arg)
    return p


def arguments():
    p = parser()
    argv = sys.argv[1:]
    if "--web" in argv and ("--" not in argv or argv.index("--web") < argv.index("--")):
        argv[argv.index("--web")] = "serve"
    args = {k: v for k, v in vars(p.parse_args(argv)).items() if v is not None}
    if args["action"] == "placement" and "answer" in args:
        args["answers"] = [
            dict(id=cid, assessment=level) for cid, level in args.pop("answer")
        ]
    if args["action"] == "tutor_live":
        if args["intent"] == "open":
            if "id" not in args or {"last_turn_id", "check_id", "message"} & args.keys():
                p.error("Opening a lesson requires a concept ID")
        elif not {"session_id", "last_turn_id"} <= args.keys():
            p.error("Continuing requires --session-id and --last-turn-id")
        if (args["intent"] in {"ask", "answer"}) != ("message" in args):
            p.error("Use --message for ask or answer")
    return args


def run_model(data, course, **args):
    # Let providers shut down their sockets and subprocesses on Ctrl+C.
    cancel = threading.Event()
    previous = signal.signal(signal.SIGINT, lambda *_: cancel.set())
    try:
        result = model(data, course=course, cancel=cancel, **args)
        if cancel.is_set():
            raise KeyboardInterrupt
        return result
    finally:
        signal.signal(signal.SIGINT, previous)


def open_browser(url, disabled=False):
    if disabled or any(
        os.environ.get(key) for key in ("SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY")
    ):
        return
    try:
        webbrowser.open(url)
    except (OSError, webbrowser.Error):
        pass


def _publish_deck(output, package):
    """Never replace a destination, even when another export wins the race."""
    from tempfile import NamedTemporaryFile

    with NamedTemporaryFile(dir=output.parent, prefix=".anki-", delete=False) as temp:
        path = Path(temp.name)
        try:
            temp.write(package)
            temp.flush()
            os.fsync(temp.fileno())
            temp.close()
            if os.name == "nt":
                # MoveFile on Windows fails if the target already exists.
                path.rename(output)
            else:
                os.link(path, output)
        finally:
            temp.close()
            path.unlink(missing_ok=True)


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    machine = "--json" in sys.argv[1:]
    action = None
    code = 0
    try:
        a = arguments()
        data = a.pop("data_dir", DEFAULT).expanduser().resolve()
        machine = a.pop("json", False)
        action = a.pop("action")
        course = a.pop(
            "course",
            "" if action in {"demo", "demo_clear", "ingest_preview"} else "Orbit",
        )
        if action == "mcp":
            from .mcp_server import serve

            return serve(data)
        if action in {"serve", "desktop"}:
            from .web import server

            tls = None
            if ("cert" in a) != ("key" in a):
                raise TLSRequired("HTTPS requires both --cert and --key")
            if "cert" in a or "key" in a:
                import ssl

                tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                tls.load_cert_chain(a["cert"], a["key"])
            if action == "desktop":
                from .desktop import run

                return run(
                    data,
                    port=a.get("port"),
                    demo=a["demo"],
                    lan=a["lan"],
                    tls=tls,
                    machine=machine,
                )
            with server(data, a["port"], lan=a["lan"], tls=tls) as srv:
                if a["demo"]:
                    handle(data, "demo")
                url = f"{srv.scheme}://127.0.0.1:{srv.server_port}"
                info = {"url": url}
                if srv.pairing:
                    info.update(
                        pin=srv.pairing.pin,
                        urls=srv.pairing.info(srv.scheme, srv.server_port)["urls"],
                    )
                print(json.dumps(info) if machine or srv.pairing else url, flush=True)
                if not a["no_open"]:
                    threading.Thread(
                        target=open_browser, args=(url,), daemon=True
                    ).start()
                try:
                    srv.serve_forever()
                except KeyboardInterrupt:
                    pass
                return 0
        if action == "plan":
            action = "panorama"
        if action == "note":
            if "card" in a:
                from .cards import parse_json

                source = a["card"]
                raw = (
                    sys.stdin.read()
                    if source == "-"
                    else Path(source).read_text("utf-8-sig")
                )
                a["card"] = parse_json(raw)
            elif "note" not in a:
                raise ValueError("Supply a note or card")
        if action in TASKS | tutor.ACTIONS | {"mock_create", "mock_submit"} or (
            action == "grade" and "media_id" in a
        ):
            a["task"] = action
            action = "ask"
        if action == "audio_brief":
            output = a.pop("output", None)
            fmt = a.pop("format", "md" if output and output.suffix.lower() == ".md" else "txt")
            result = handle(data, action, course, **a)
            body = result["markdown" if fmt == "md" else "text"]
            if output:
                if not result["items"]:
                    raise LookupError("No readable material")
                # Explicit export only. Never replace an existing note or library.
                try:
                    with output.open("x", encoding="utf-8", newline="\n") as target:
                        target.write(body)
                except FileExistsError:
                    result, code = {"error": "Output already exists"}, 2
                else:
                    result = dict(file=output.name, count=result["count"],
                                  estimated_seconds=result["estimated_seconds"])
            elif not machine:
                result = dict(content=body or ("No readable material." if a.get("lang") == "en" else "暂无可朗读的内容。"))
        elif action == "export-anki":
            name = re.sub(r"[^\w-]", "_", course)
            output = a.get("output", Path(f"naiwa-coach-{name}.apkg"))
            package = anki_package(data, course)
            try:
                _publish_deck(output, package)
            except FileExistsError:
                result, code = dict(error="Output already exists", file=str(output)), 2
            else:
                result = dict(file=str(output), bytes=len(package))
        elif action == "ask":
            result = run_model(data, course, **a)
            if result.get("error"):
                code = 2
        else:
            result = handle(data, action, course, **a)
    except KeyboardInterrupt:
        result, code = {"error": "Cancelled"}, 130
    except KeyError:
        result, code = {"error": "Missing required field"}, 2
    except LookupError:
        result, code = {"error": "未覆盖 / No coverage"}, 4
    except TLSRequired as exc:
        result, code = {"error": str(exc)}, 2
    except ValueError:
        code = 4 if action == "page" else 2
        result = {
            "error": "未覆盖 / No coverage"
            if code == 4
            else "Check arguments, study step and configuration"
        }
    except Exception:
        result, code = {"error": "Check input, step, data folder and configuration"}, 2
    if machine:
        print(json.dumps(result, ensure_ascii=False))
    elif "content" in result:
        print(result["content"])
    else:
        status = result.pop("status", None)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        if status:
            print(status)
    return code


if __name__ == "__main__":
    sys.exit(main())
