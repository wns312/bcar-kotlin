"""Sequential batch checkpoints. Contains only segment numbers and aggregate counts."""

import json
import os
import time
from pathlib import Path

MAX_IDLE = 5
MAX_HOPS = 300


def initial(first, last, catch_up):
    if not 0 <= first <= last < 60:
        raise ValueError("Invalid part range")
    todo = list(range(first, last + 1))
    if catch_up:
        todo += list(range(first))
    return {
        "seq": 0,
        "todo": todo,
        "pending": [],
        "idle": {},
        "hold": {},
        "incomplete": {},
        "saved": 0,
    }


def load(folder):
    paths = sorted(Path(folder).glob("state-*.json"))
    if not paths:
        raise RuntimeError("No batch checkpoint")
    state = json.loads(paths[-1].read_text())
    if state["seq"] != len(paths) - 1:
        raise RuntimeError("Missing batch checkpoint")
    return state


def save(state, folder):
    path = Path(folder) / f"state-{state['seq']:04}.json"
    path.parent.mkdir(exist_ok=True, parents=True)
    with path.open("x") as out:
        json.dump(state, out)
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print("file=" + str(path), file=output)
        print("seq=" + str(state["seq"]), file=output)


def wait_for_window(state):
    # Wait only on a follow-up, before acquiring any source permits.
    deadline = max((state["hold"].get(site, 0) for site in state["pending"]), default=0)
    delay = deadline - time.time()
    if 0 < delay <= 480:
        time.sleep(delay)


def eligible(state, sites):
    targets = state["pending"] or list(sites)
    now = time.time()
    return [s for s in targets if s not in state["hold"] or 0 < state["hold"][s] <= now]


def advance(state, results, remaining, holds):
    """Finish one batch. A new batch gets only unfinished segments of this part."""
    part = state["todo"][0]
    state["seq"] += 1
    state["hold"].update(holds)
    retry = []
    for site, counts in results.items():
        saved = counts.get("saved_broker", 0) + counts.get("saved_direct", 0)
        state["saved"] += saved
        if site not in remaining:
            state["idle"].pop(site, None)
            continue
        idle = 0 if saved else state["idle"].get(site, 0) + 1
        state["idle"][site] = idle
        if idle >= MAX_IDLE:
            state["hold"][site] = 0
            state["incomplete"].setdefault(str(part), []).append(site)
        else:
            retry.append(site)
    for site in remaining:
        if site not in results:
            state["incomplete"].setdefault(str(part), []).append(site)
    state["pending"] = retry
    if not retry:
        state["todo"].pop(0)
    status = (
        "followup"
        if retry
        else ("incomplete" if str(part) in state["incomplete"] else "finished")
    )
    print(
        "TRADE",
        status,
        part,
        "pending",
        retry,
        "held",
        state["incomplete"].get(str(part), []),
        "saved_total",
        state["saved"],
        flush=True,
    )
    if state["seq"] >= MAX_HOPS and state["todo"]:
        raise RuntimeError("Hop limit reached")


def plan():
    first, last = int(os.environ["FIRST"]), int(os.environ["LAST"])
    mode = os.environ["MODE"]
    catch_up = os.environ["CATCH_UP"] == "true"
    if mode != "apply" and (first != last or catch_up):
        raise ValueError("Invalid range")
    state = initial(first, last, catch_up)
    save(state, "checkpoint")
    slots(len(state["todo"]))


def slots(n):
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print("slots=" + json.dumps(list(range(n))), file=output)


if __name__ == "__main__":
    import sys

    if sys.argv[1] == "plan":
        plan()
    else:
        state = load("checkpoint")
        n = len(state["todo"])
        print(
            "TRADE remaining",
            state["todo"],
            "incomplete",
            state["incomplete"],
            "saved_total",
            state["saved"],
        )
        if sys.argv[1] == "next":
            slots(min(MAX_HOPS - state["seq"], n + MAX_IDLE - 1) if n else 0)
        elif n or state["incomplete"]:
            raise SystemExit("Unfinished segments. See aggregate results.")
