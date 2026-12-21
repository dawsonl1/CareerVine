-- CAR-281: outreach promotes a prospect to a contact, and unanswered outreach
-- sends them back.
--
-- Sending or scheduling an email to a prospect/bench contact makes them
-- 'active' and stamps outreach_promoted_at. A reply, meeting or logged
-- interaction makes the promotion permanent (the stamp is cleared). If the
-- outreach goes unanswered, a week after its last email the contact returns
-- to 'prospect' and the stamp is cleared. Only stamped contacts are ever
-- demoted, so a contact the user added as active never moves.
--
-- Additive and nullable: safe to apply before the code that reads it.
ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS outreach_promoted_at timestamptz;

COMMENT ON COLUMN public.contacts.outreach_promoted_at IS
  'CAR-281: set when an outbound or scheduled email promoted this contact from prospect/bench to active. Cleared when the promotion becomes permanent (reply, meeting, logged interaction) or is undone (unanswered for a week after the last email, or the scheduled email was cancelled).';

-- The demotion sweep scans only stamped contacts.
CREATE INDEX IF NOT EXISTS contacts_outreach_promoted_at_idx
  ON public.contacts (outreach_promoted_at)
  WHERE outreach_promoted_at IS NOT NULL;
