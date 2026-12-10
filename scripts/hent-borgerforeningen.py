"""Læs offentlige arrangementer fra Borgerforeningens Wix-side."""

import argparse
from datetime import date, datetime, time, timedelta
from html.parser import HTMLParser
import json
from pathlib import Path
import re
from urllib.parse import urlparse
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

KILDE = "https://www.auningborgerforening.dk/kulturkalenderen"
MAANEDER = "januar februar marts april maj juni juli august september oktober november december".split()
MAANED = "|".join(MAANEDER)
DATO = re.compile(
    rf"(?:(\d{{1,2}})\.\s*(?:({MAANED})\s*)?[-–—]\s*)?"
    rf"(\d{{1,2}})\.\s*({MAANED})\s+(\d{{4}})", re.I
)
TID = re.compile(r"(?<!\d)([01]?\d|2[0-3])[.:]([0-5]\d)(?!\d)")


class Tekst(HTMLParser):
    def __init__(self):
        super().__init__()
        self.dele = []

    def handle_starttag(self, tag, attrs):
        if tag == "br":
            self.dele.append("\n")

    def handle_endtag(self, tag):
        if tag in {"p", "div", "li"}:
            self.dele.append("\n\n")

    def handle_data(self, data):
        self.dele.append(data)


def tekst(html):
    parser = Tekst()
    parser.feed(html or "")
    return "\n".join(linje.strip() for linje in "".join(parser.dele).splitlines()).strip()


def tider(tekstfelt, tz):
    dato, _, klokke = tekstfelt.partition("·")
    match = DATO.fullmatch(dato.strip())
    if not match:
        raise ValueError(f"Ukendt datoformat: {dato}")
    fra, fra_md, til, til_md, aar = match.groups()
    sidste = date(int(aar), MAANEDER.index(til_md.lower()) + 1, int(til))
    foerste = sidste
    if fra:
        maaned = MAANEDER.index(fra_md.lower()) + 1 if fra_md else sidste.month
        foerste = date(sidste.year - (maaned > sidste.month), maaned, int(fra))
    klokker = [time(int(h), int(m)) for h, m in TID.findall(klokke)]
    if sidste < foerste or len(klokker) > 2:
        raise ValueError(f"Ukendt datointerval: {tekstfelt}")
    start = datetime.combine(foerste, klokker[0] if klokker else time(), tz)
    if len(klokker) == 2:
        slut = datetime.combine(sidste, klokker[1], tz)
        if slut < start:
            slut += timedelta(days=1)
    elif foerste != sidste or not klokker:
        slut = datetime.combine(sidste, time(23, 59), tz)
    else:
        slut = None
    return start.isoformat(), slut.isoformat() if slut else None


def udtraek(html, tz):
    match = re.search(r'<script[^>]+id=["\']wix-warmup-data["\'][^>]*>(.*?)</script>', html, re.S)
    if not match:
        raise ValueError("Wix-data mangler på kalendersiden")
    ops = json.loads(match[1])["platform"]["ssrPropsUpdates"]
    felter = {}
    for op in ops:
        for key, props in op.items():
            felter.setdefault(key, {}).update(props)
    ids = felter["comp-mwp0v2e4"]["items"]
    if not ids:
        raise ValueError("Kalenderen returnerede en tom liste. Beholder seneste import.")

    events = []
    set_so_far = set()
    for id_ in ids:
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", id_):
            raise ValueError("Ukendt Wix arrangements-ID")

        def felt(component):
            return felter.get(f"{component}__{id_}", {})

        titel = tekst(felt("comp-mwp1a73n").get("html"))
        start, slut = tider(tekst(felt("comp-mwp1o42e").get("html")), tz)
        if not titel:
            raise ValueError(f"Titel mangler for {id_}")
        beskr = tekst(felt("comp-mwp229nc").get("html"))
        pris = tekst(felt("comp-mx1oyw7y").get("html"))
        billede = felt("comp-mwp1sbmb").get("uri") or ""
        if re.fullmatch(r"[a-zA-Z0-9_~.-]+\.(?:png|jpe?g|webp|gif|avif)", billede, re.I):
            billede = "https://static.wixstatic.com/media/" + billede
        image_url = urlparse(billede)
        if image_url.scheme != "https" or image_url.hostname != "static.wixstatic.com":
            billede = None
        key = (titel.casefold(), start, slut)
        if key in set_so_far:
            continue
        set_so_far.add(key)
        events.append({
            "id": f"wix-{id_}", "titel": titel, "beskrivelse": beskr,
            "start_ts": start, "slut_ts": slut, "pris_tekst": pris,
            "kilde_url": KILDE, "billede_url": billede,
            "kategori": "andet", "maalgruppe": "alle", "omraade": "auning",
            "status": "aflyst" if re.search(r"\baflyst\b", titel, re.I) else "godkendt",
        })
    return sorted(events, key=lambda event: (event["start_ts"], event["id"]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--html", type=Path, help="Læs en lokalt gemt side")
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parents[1] / "borgerforeningen.json")
    args = parser.parse_args()
    if args.html:
        html = args.html.read_text(encoding="utf-8-sig")
    else:
        request = Request(KILDE, headers={"User-Agent": "AuningKalender/1.0"})
        with urlopen(request, timeout=30) as response:
            html = response.read().decode("utf-8-sig")
    events = udtraek(html, ZoneInfo("Europe/Copenhagen"))
    midlertidig = args.output.with_suffix(".tmp")
    midlertidig.write_text(json.dumps(events, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    midlertidig.replace(args.output)
    print(f"{len(events)} arrangementer, heraf {sum(bool(e['billede_url']) for e in events)} med billedlink.")


if __name__ == "__main__":
    main()
