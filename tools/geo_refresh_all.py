"""Run both collection publishers with one in-memory inventory per build."""

from functools import cache

import geo_publish_public
import geo_refresh_preview


def main():
    # Keep the shared data local to this build. Approval checks and R2 reads
    # stay independent, and neither publisher persists the raw vehicle rows.
    load_inventory = cache(geo_refresh_preview.scan_live_inventory)
    try:
        geo_publish_public.main([], load_inventory=load_inventory)
    finally:
        # A public rendering failure must not prevent the private review update.
        # The original exception still fails the build when the preview succeeds.
        geo_refresh_preview.main(["--publish", "--ocr-limit", "300"], load_inventory=load_inventory)


if __name__ == "__main__":
    main()
