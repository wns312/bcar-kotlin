-- A partner inquiry generates an event even when its receipt is hidden from staff.
-- Filter before grouping, pagination and export. A partner entry page is also
-- identifying, so exclude those visits from the legacy report.
CREATE VIEW staff_classified_events AS
SELECT e.* FROM classified_events e
WHERE (e.listing_id IS NULL OR (
    NOT (length(e.listing_id)=22 AND substr(e.listing_id,1,1)='p'
      AND substr(e.listing_id,2) NOT GLOB '*[^0-9a-f]*')
    AND NOT EXISTS (SELECT 1 FROM partner_listings l WHERE l.listing_id=e.listing_id)
  ))
  AND NOT EXISTS (
    SELECT 1 FROM visits v WHERE v.id=e.visit_id AND v.entry_listing IS NOT NULL
      AND ((length(v.entry_listing)=22 AND substr(v.entry_listing,1,1)='p'
        AND substr(v.entry_listing,2) NOT GLOB '*[^0-9a-f]*')
        OR EXISTS (SELECT 1 FROM partner_listings l WHERE l.listing_id=v.entry_listing))
  );

CREATE VIEW staff_report_events AS SELECT * FROM staff_classified_events WHERE is_internal=0;
