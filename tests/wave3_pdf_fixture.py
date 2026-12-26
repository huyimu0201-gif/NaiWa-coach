"""Generate original course material for the page-reader tests and screenshots."""

from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

TITLE = "Circuit Notes.pdf"
COURSE = "电路基础"
INK = ".08 .17 .27"
TEAL = ".01 .40 .38"
MUTED = ".26 .36 .46"


def text(x, y, size, label, font="Regular", color=INK):
    literal = label.replace("(", r"\(").replace(")", r"\)")
    return f"BT /{font} {size} Tf {color} rg {x} {y} Td ({literal}) Tj ET"


def _page(writer, content, rotation=0):
    sheet = writer.add_blank_page(700, 460)
    fonts = DictionaryObject()
    for label, base in [("Regular", "Helvetica"), ("Bold", "Helvetica-Bold")]:
        fonts[NameObject("/" + label)] = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/" + base),
            }
        )
    sheet[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): fonts})
    stream = DecodedStreamObject()
    stream.set_data("\n".join(content).encode("ascii"))
    sheet[NameObject("/Contents")] = writer._add_object(stream)
    if rotation:
        sheet.rotate(rotation)


def _diagram():
    return [
        ".94 .97 .97 rg 42 72 226 240 re f",
        f"{INK} RG 2.4 w 137 285 m 137 257 l 127 257 l 127 217 l 147 217 l "
        "147 257 l 137 257 l S 137 217 m 137 165 l 127 165 l 127 125 l 147 125 l "
        "147 165 l 137 165 l S 137 125 m 137 105 l S 121 105 m 153 105 l S "
        "127 99 m 147 99 l S 133 93 m 141 93 l S",
        f"{TEAL} RG 137 191 m 212 191 l S 7 w 1 J 137 191 m 137 191 l S "
        "212 191 m 212 191 l S 137 285 m 137 285 l S",
        text(82, 280, 16, "Vin", "Bold", TEAL),
        text(164, 233, 16, "R1", "Bold"),
        text(164, 140, 16, "R2", "Bold"),
        text(193, 203, 15, "Vout", "Bold", TEAL),
    ]


def write_pdf(path, *, revision="DC CIRCUITS", rotation=0, private=False):
    writer = PdfWriter()
    _page(
        writer,
        [text(42, 336, 25, "Series current is the same through both resistors.")],
    )
    content = [
        f"{TEAL} rg 0 451 700 9 re f",
        text(42, 414, 13, "UNIT 02    /    " + revision, "Bold", TEAL),
        text(615, 414, 13, "02 / 03", "Bold", MUTED),
        text(42, 365, 34, "The voltage divider", "Bold"),
        text(
            42,
            336,
            16,
            "Two resistors divide the supply voltage in proportion to their resistances.",
            color=MUTED,
        ),
        *_diagram(),
        text(298, 282, 14, "OUTPUT VOLTAGE", "Bold", TEAL),
        text(298, 243, 22, "Vout = Vin x R2 / (R1 + R2)", "Bold"),
        text(298, 198, 16, "With a 12 V source and two equal resistors,"),
        text(298, 174, 16, "the output voltage is 6 V."),
        text(298, 125, 14, "APPLICABILITY", "Bold", TEAL),
        text(298, 96, 16, "Assume negligible current through the meter."),
        text(42, 30, 12, "LAB NOTES     /     ELECTRICAL FUNDAMENTALS", "Bold", MUTED),
    ]
    if private:
        content = [
            text(44, 210, 16, "Q: Give reference?"),
            text(44, 170, 16, "Answer: PRIVATE_KEYLINE"),
        ]
    _page(writer, content, rotation)
    _page(
        writer,
        [text(42, 336, 22, "A finite meter resistance changes the divider ratio.")],
    )
    with path.open("wb") as f:
        writer.write(f)


def seed(data, folder, course=COURSE, *, choice=False):
    from contextlib import closing

    from cram_coach import db, engine, service

    folder.mkdir()
    write_pdf(folder / TITLE)
    service.handle(data, "setup", course, coach_mode="free")
    service.handle(data, "ingest", course, path=folder, offline=True)
    with closing(db.connect(data)) as conn, conn:
        pid = conn.execute(
            "SELECT id FROM pages WHERE course=? AND num=2", (course,)
        ).fetchone()[0]
        # A synthetic generated question cites published lecture material.
        # Its private reference answer is not embedded in a quiz PDF.
        qid = conn.execute(
            """INSERT INTO questions(course,page_id,stem,options,answer,analysis,label)
            VALUES(?,?,?,?,?,?,?)""",
            (
                course,
                pid,
                "分压电路的输出端跨接哪个电阻？"
                if choice
                else "写出串联分压电路的输出电压，并说明仪表的适用条件。",
                "A. R2 [Circuit Notes.pdf p.2]\nB. R1" if choice else "",
                "A"
                if choice
                else r"$V_{out}=V_{in}\frac{R_2}{R_1+R_2}$；忽略电压表的分流。",
                "串联支路电流相同 [Circuit Notes.pdf p.1]。注意电压表的输入电阻 (Circuit Notes.pdf p.3)。",
                engine.GENERATED,
            ),
        ).lastrowid
    service.handle(data, "drill", course, question_id=qid)
    return pid
