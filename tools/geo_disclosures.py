"""Read vehicle disclosures from the matched inspection record and vehicle detail."""

from datetime import date, datetime, timedelta, timezone
from html.parser import HTMLParser
import re


class RegistrationTable(HTMLParser):
    """Read only adjacent heading/value cells from the basic information in form 82."""

    def __init__(self):
        super().__init__()
        self.fields = {}
        self.heading = None
        self.cell = None

    def handle_starttag(self, tag, attrs):
        if tag in ("tr", "table"):
            self.heading = self.cell = None
        elif tag in ("th", "td"):
            self.cell = []

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if tag not in ("th", "td") or self.cell is None:
            return
        value = "".join("".join(self.cell).split())
        self.cell = None
        if tag == "th":
            self.heading = value
        elif self.heading:
            if self.heading in ("②자동차등록번호", "③연식", "⑤최초등록일"):
                self.fields.setdefault(self.heading, []).append(value)
            self.heading = None


def report_registration(body, plate):
    parser = RegistrationTable()
    try:
        parser.feed(body.decode("utf-8-sig"))
        parser.close()
        fields = parser.fields
        if fields.get("②자동차등록번호") != ["".join(plate.split())]:
            return None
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
    """Do not trust legacy booleans, which also encoded parse failures as false."""
    try:
        at = datetime.fromisoformat(detail.get("disclosureCheckedAt") or "")
        if not timedelta(0) <= now - at <= timedelta(days=7):
            return None
    except (TypeError, ValueError):
        return None
    if not all(isinstance(detail.get(k), bool) for k in ("hasSeizure", "hasMortgage")):
        return None
    return {
        "hasSeizure": detail["hasSeizure"], "hasMortgage": detail["hasMortgage"],
        "disclosureCheckedAt": at.astimezone(timezone.utc).isoformat(),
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
