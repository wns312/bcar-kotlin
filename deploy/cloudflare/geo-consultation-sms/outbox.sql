-- Install only for the SMS-enabled inbox. Do not enqueue historical inquiries.
CREATE TABLE consultation_sms (
  consultation_id INTEGER NOT NULL REFERENCES consultations(id) ON DELETE CASCADE,
  recipient INTEGER NOT NULL CHECK (recipient IN (1,2)),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sending','accepted','failed','unknown')),
  batch TEXT,
  attempted_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (consultation_id, recipient)
) STRICT;
CREATE INDEX consultation_sms_due ON consultation_sms (recipient, state, attempted_at);
CREATE INDEX consultation_sms_batch ON consultation_sms (batch) WHERE batch IS NOT NULL;

CREATE TRIGGER consultation_sms_received AFTER INSERT ON consultations
BEGIN
  INSERT INTO consultation_sms (consultation_id, recipient) VALUES (NEW.id,1), (NEW.id,2);
END;
