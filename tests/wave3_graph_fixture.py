"""Synthetic mechanics chapters for graph tests and the public gallery."""

from contextlib import closing

from cram_coach import mastery, srs
from cram_coach.db import connect

COURSE = "基础力学"


def seed(data):
    with closing(connect(data)) as db, db:
        db.execute(
            """INSERT INTO courses(name,template,daily_hours)
               VALUES(?,'stem_formula',0.5)""",
            (COURSE,),
        )

        def add(chapter, title, body, stem, answer, page, *, prereqs="[]", paper=False):
            file = "力学模拟卷.pdf" if paper else "运动与力.md"
            file_id = db.execute(
                "INSERT INTO files(course,path) VALUES(?,?)", (COURSE, file)
            ).lastrowid
            db.execute(
                "INSERT INTO file_tiers(file_id,course,tier,source) VALUES(?,?,?,'manual')",
                (file_id, COURSE, "T0" if paper else "T1"),
            )
            pid = db.execute(
                """INSERT INTO pages(course,file_id,filename,num,title,body,ocr,anchor)
                   VALUES(?,?,?,?,?,?,0,?)""",
                (COURSE, file_id, file, page, title, body, title),
            ).lastrowid
            cid = db.execute(
                """INSERT INTO concepts(course,chapter,title,stars,prereqs)
                   VALUES(?,?,?,3,?)""",
                (COURSE, chapter, title, prereqs),
            ).lastrowid
            db.execute("INSERT INTO concept_pages VALUES(?,?,1)", (cid, pid))
            qid = db.execute(
                """INSERT INTO questions(course,page_id,stem,answer,analysis)
                   VALUES(?,?,?,?,'仅作合成测试的解题过程')""",
                (COURSE, pid, stem, answer),
            ).lastrowid
            if paper:
                db.execute(
                    "INSERT INTO paper_items VALUES(?,?,?,?)", (qid, file_id, "7", 8)
                )
                db.execute("INSERT INTO paper_sealed VALUES(?,0)", (pid,))
            return cid, qid

        first, q1 = add(
            "第一章 · 运动学",
            "速度与位移",
            "公式：$v^2-v_0^2=2ax$\n适用条件：物体做匀变速直线运动，速度和位移须沿同一正方向取值。",
            "匀加速直线运动中，初速度为零，加速度为 2 米每二次方秒，前 4 秒的位移为几米？",
            "16",
            4,
        )
        other, q2 = add(
            "第二章 · 受力分析",
            "滑动摩擦力",
            "公式：$f=\\mu N$\n适用条件：两接触面发生相对滑动。",
            "滑动摩擦因数为 0.2，正压力为 20 牛，求摩擦力大小。",
            "4",
            12,
        )
        middle, q3 = add(
            "第三章 · 动力学",
            "合力与加速度",
            "公式：$F_{\\mathrm{net}}=ma$\n前提：物体质量不变，在惯性参考系中分析。",
            "合力为 12 牛，物体质量为 3 千克，求加速度大小。",
            "4",
            21,
            prereqs=f"[{first}]",
        )
        last, q4 = add(
            "第四章 · 综合应用",
            "水平面上的制动距离",
            "密封试卷原图不能作为公开公式：不可见=99\n条件：隐藏内容",
            "小车在水平路面上匀减速至停止。制动力不变，初速度加倍，制动距离变为原来的几倍？",
            "4",
            3,
            prereqs=f"[{middle},{other}]",
            paper=True,
        )
        for cid, qid, tag in ((first, q1, "forgot_formula"), (last, q4, "misread")):
            attempt = db.execute(
                """INSERT INTO attempts(course,qid,response,score,mistake_tag,feedback)
                   VALUES(?,?,'不公开的个人作答',0,?,'[]')""",
                (COURSE, qid, tag),
            ).lastrowid
            srs.record(db, COURSE, cid, qid, 1, mistake_tag=tag, attempt_id=attempt)
        mastery.record(db, COURSE, q4, False, {})
        return (first, other, middle, last), (q1, q2, q3, q4)


def grow(db, count, *, miss_every=10):
    """Add disjoint ten-step chains to the four-topic test fixture."""
    assert db.execute("SELECT count(*) FROM concepts").fetchone()[0] == 4
    db.executemany(
        """INSERT INTO concepts(id,course,chapter,title,stars,prereqs)
           VALUES (?,?,?,?,3,?)""",
        (
            (
                i,
                COURSE,
                f"Section {(i - 5) // 100 + 1}",
                f"Sample {i:05}",
                f"[{i - 1}]" if (i - 5) % 10 else "[]",
            )
            for i in range(5, count + 5)
        ),
    )
    db.execute(
        """INSERT INTO pages(id,course,filename,num,title,body)
           SELECT id,course,'sample.md',id,title,'Formula: $F = ma$.'
           FROM concepts WHERE id>4"""
    )
    db.execute("INSERT INTO concept_pages SELECT id,id,1 FROM pages WHERE id>4")
    db.execute(
        """INSERT INTO questions(id,course,page_id,stem,answer)
           SELECT id,course,id,'What is the basic law of motion?','F = ma'
           FROM pages WHERE id>4"""
    )
    db.execute(
        """INSERT INTO attempts(course,qid,score)
           SELECT course,id,0 FROM questions WHERE id>4 AND (id-4)%?=0""",
        (miss_every,),
    )
