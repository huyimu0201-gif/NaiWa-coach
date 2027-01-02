"""Built UI regression checks with the same isolated server as prism_release."""
from contextlib import closing
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from prism_release import COURSE, ROOT, fixture


def populate(folder):
    sys.path.insert(0, str(ROOT))
    from wave3_graph_fixture import connect, grow

    with closing(connect(folder)) as db, db:
        grow(db, 158)
        db.execute("INSERT INTO courses(name,template) VALUES('Atlas','stem_formula')")
        fid = db.execute("INSERT INTO files(course,path) VALUES('Atlas','面积.md')").lastrowid
        pid = db.execute(
            """INSERT INTO pages(course,file_id,filename,num,title,body,anchor)
               VALUES('Atlas',?,'面积.md',1,'面积','矩形面积等于长乘宽。','面积')""", (fid,)
        ).lastrowid
        cid = db.execute(
            "INSERT INTO concepts(course,chapter,title) VALUES('Atlas','图形','面积')"
        ).lastrowid
        db.execute("INSERT INTO concept_pages VALUES(?,?,1)", (cid, pid))
        db.execute(
            """INSERT INTO questions(course,page_id,stem,answer)
               VALUES('Atlas',?,'矩形每排有 5 个单位格，共 3 排，一共有多少个单位格？','15')""", (pid,)
        )


def exercise(page, url, folder):
    from playwright.sync_api import expect

    t = page.get_by_test_id
    page.set_default_timeout(10000)
    page.add_init_script("""
        localStorage.cc_course ||= '基础力学';
        localStorage.cc_lang = 'zh';
        window.violations = [];
        addEventListener('securitypolicyviolation', e => violations.push(e.violatedDirective));
    """)
    page.goto(url + "/?no_onboarding=1&theme=crystal")
    t("dashboard-primary-cta").wait_for()
    # Simulate a local CLI import while the user is on Today.
    subprocess.run([ROOT / ".venv/Scripts/python.exe", __file__, folder], check=True)
    t("course-switcher").click()
    page.locator(".nw-course-option").filter(has_text="Atlas").click()
    t("nav-practice").click()
    t("practice-tab-drill").click()
    t("practice-start-btn").click()
    expect(t("practice-stem")).to_contain_text("单位格")
    for attempt in range(2):
        for step in (2, 3):
            expect(t("practice-next-btn")).to_contain_text(f"{step}/6")
            t("practice-next-btn").click()
        idea = t("practice-intuition-input")
        expect(idea).to_have_value("")
        if attempt:
            break
        idea.fill("3 x 5 = 15")
        idea.press("Enter")
        answer = t("practice-answer-input")
        answer.fill("每排有 5 个单位格，共 3 排。\n用乘法求总数：3 × 5 = 15\n15")
        answer.press("Control+Enter")
        expect(t("practice-grade-result")).to_contain_text("练习已通过")
        t("practice-next-btn").click()
        expect(t("practice-next-btn")).to_contain_text("再练本题")
        t("practice-next-btn").click()
    print("course refresh, multiline grade and fresh retry OK")
    t("course-switcher").click()
    page.locator(".nw-course-option").filter(has_text=COURSE).click()
    t("nav-practice").click()
    t("review-open-graph").click()
    t("graph-tab-mindmap").click()
    nodes = page.locator(".nw-logic-node")
    # React Flow virtualizes courses larger than 90 nodes.
    expect(page.locator(".nw-logic-footer")).to_contain_text("162/162")
    nodes.first.wait_for()
    for width, height in [(1440, 900), (1055, 844), (900, 720)]:
        page.set_viewport_size(dict(width=width, height=height))
        page.wait_for_timeout(550)
        margins = nodes.evaluate_all("""nodes => {
            const stage = document.querySelector('.nw-logic-stage').getBoundingClientRect();
            const boxes = nodes.map(n => n.getBoundingClientRect());
            return [Math.min(...boxes.map(b => b.left - stage.left)),
                    Math.min(...boxes.map(b => stage.right - b.right))];
        }""")
        assert nodes.count() > 1 and min(margins) >= -0.5, (width, margins)
        print(width, "162 topics, horizontal margins", margins)
    assert not page.evaluate("violations")


def main():
    from playwright.sync_api import sync_playwright

    with TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        folder = Path(tmp) / "study"
        with fixture(folder) as url, sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            page = browser.new_page(viewport=dict(width=1440, height=900))
            errors = []
            page.on("pageerror", lambda exc: errors.append(str(exc)))
            try:
                exercise(page, url, folder)
                assert not errors, errors
            finally:
                browser.close()


if __name__ == "__main__":
    if len(sys.argv) > 1:
        populate(Path(sys.argv[1]))
    else:
        main()
