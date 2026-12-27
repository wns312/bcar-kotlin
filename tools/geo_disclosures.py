"""Read vehicle disclosures from the matched inspection record and vehicle detail."""

from datetime import date, datetime, timezone
from html.parser import HTMLParser
import json
import re


class InspectionTable(HTMLParser):
    """Read form 82 headings and their adjacent cells, never the explanatory text."""

    def __init__(self):
        super().__init__()
        self.fields = {}
        self.heading = self.cell = None
        self.choices = []
        self.in_script = False
        self.marks = {}
        self.parts = {}
        self.part = None

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            self.in_script = True
        elif tag in ("tr", "table"):
            self.heading = self.cell = self.part = None
        elif tag in ("th", "td"):
            self.cell = []
            self.choices = []
        elif tag == "input" and self.cell is not None:
            attrs = dict(attrs)
            if (attrs.get("type") or "").lower() in ("checkbox", "radio"):
                self.choices.append(("checked" in attrs, len(self.cell)))
        elif tag == "img" and self.cell is not None:
            key = dict(attrs).get("id") or ""
            if re.fullmatch(r"acc(out|bone)_[0-9]+", key):
                self.part = key, len(self.cell)

    def handle_data(self, data):
        if self.in_script:
            # These are the print form's icon assignments. Never run the supplied script.
            assignments = r"(?:^|[;{])\s*(?:(?:var|let|const)\s+)?ucAcc(Out|Bone)Check\s*=\s*'([^'\r\n]*)'"
            for group, raw in re.findall(assignments, data, re.MULTILINE):
                try:
                    marks = json.loads(raw)
                except (ValueError, RecursionError):
                    continue
                if isinstance(marks, dict):
                    self.marks.setdefault(group.lower(), []).append(marks)
        elif self.cell is not None:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if tag == "script":
            self.in_script = False
        if tag == "label" and self.part and self.cell is not None:
            key, start = self.part
            number = key.split("_")[1]
            label = " ".join("".join(self.cell[start:]).split())
            match = re.fullmatch(rf"(?:{number}\.\s*)?([가-힣() ]{{1,40}})", label)
            if match:
                self.parts.setdefault(key, []).append(match[1])
            self.part = None
        if tag not in ("th", "td") or self.cell is None:
            return
        value = "".join("".join(self.cell).split())
        if tag == "th":
            self.heading = re.sub(r"\(유의사항[0-9]+\.?참조\)$", "", value)
        elif self.heading:
            if self.heading in ("②자동차등록번호", "③연식", "⑤최초등록일"):
                self.fields.setdefault(self.heading, []).append(value)
            elif self.heading in ("⑫사고이력", "사고이력", "단순수리"):
                name = self.heading.removeprefix("⑫")
                self.fields.setdefault(name, []).append(self.selected_label() if self.choices else value)
            self.heading = None
        self.cell = self.part = None

    def selected_label(self):
        # On the print form each input precedes its own label, sometimes without a <label> wrapper.
        selected = [i for i, (checked, _) in enumerate(self.choices) if checked]
        if len(selected) != 1:
            return None
        index = selected[0]
        start = self.choices[index][1]
        end = self.choices[index + 1][1] if index + 1 < len(self.choices) else len(self.cell)
        return "".join("".join(self.cell[start:end]).split())

    def verdict(self, name):
        values = self.fields.get(name, [])
        return values[0] if len(values) == 1 and values[0] in ("있음", "없음") else "미확인"

    def repairs(self):
        repairs = []
        for key, labels in self.parts.items():
            group, number = key.removeprefix("acc").split("_")
            sources = self.marks.get(group, [])
            if len(labels) != 1 or len(sources) != 1:
                continue
            marks = sources[0]
            code = str(marks.get(number, "")).upper()
            if code in ("X", "W"):
                part = labels[0]
                if key == "accbone_14":
                    pillars = [p for p in "ABC" if str(marks.get("14" + p)) == "1"]
                    if pillars:
                        part += " (" + ", ".join(pillars) + ")"
                repairs.append({"part": part, "code": code})
        return repairs


def report_disclosures(body, plate):
    parser = InspectionTable()
    try:
        parser.feed(body.decode("utf-8-sig"))
        parser.close()
    except ValueError:
        return None, None
    if parser.fields.get("②자동차등록번호") != ["".join(plate.split())]:
        return None, None
    return registration_fields(parser.fields), {
        "accident": parser.verdict("사고이력"),
        "simpleRepair": parser.verdict("단순수리"),
        "repairs": parser.repairs(),
    }


def registration_fields(fields):
    try:
        year, = fields["③연식"]
        registered, = fields["⑤최초등록일"]
        if not re.fullmatch(r"(19|20)[0-9]{2}", year) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", registered):
            return None
        date.fromisoformat(registered)
    except (KeyError, ValueError):
        return None
    return {"modelYear": int(year), "firstRegistration": registered[:7]}


def vehicle_options(detail, override=None):
    values = override.split(",") if isinstance(override, str) and override.strip() else detail.get("options")
    if not isinstance(values, list) or not all(isinstance(item, str) for item in values):
        return []
    options = list(dict.fromkeys(item.strip() for item in values if item.strip()))
    if any("".join(item.split()) in {"미확인", "미등록", "정보없음", "확인중", "-"} for item in options):
        return []
    if "없음" in options and (not override or len(options) != 1):
        return []
    return options


def checked_liens(detail, now):
    """Publish dated observations. Legacy undated flags can encode parse failures as false."""
    try:
        at = datetime.fromisoformat(detail.get("disclosureCheckedAt") or "")
        if at.tzinfo is None or at > now:
            return None
        checked_at = at.astimezone(timezone.utc).isoformat()
    except (TypeError, ValueError, OverflowError):
        return None
    if not all(isinstance(detail.get(k), bool) for k in ("hasSeizure", "hasMortgage")):
        return None
    return {
        "hasSeizure": detail["hasSeizure"], "hasMortgage": detail["hasMortgage"],
        "disclosureCheckedAt": checked_at,
    }


def own_dealer_match(vehicle, business):
    """Revalidate the collector's dealer match without inferring a public trade type."""
    detail = vehicle.get("detail") or {}
    name = "".join(business.split())
    number = vehicle.get("detailPageNum")
    return bool(
        name and vehicle.get("isActive") is True and str(vehicle.get("carNumber") or "").strip()
        and isinstance(number, str) and re.fullmatch("[0-9]+", number)
        and (detail.get("registerNumber") or "").strip() == number
        and re.search("[0-9]", detail.get("presentationNumber") or "")
        and detail.get("tradeType") in ("직접매도", "매매알선")
        and "".join((vehicle.get("agency") or "").split()) == name
        and "".join((detail.get("sellingDealer") or "").split()) == name
    )
