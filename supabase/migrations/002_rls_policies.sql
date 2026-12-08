-- QuietRoom Row Level Security (RLS) Policies
-- All client access goes through the Node.js backend using the Supabase service_role key
-- (which bypasses RLS). Direct anonymous/authenticated PostgREST access from the browser
-- is denied by default on all tables to prevent unauthorized room enumeration or data leaks.

ALTER TABLE rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE reactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE call_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY;

-- Explicitly deny anon and authenticated roles from direct table access.
-- Backend service_role retains full access.

CREATE POLICY "Deny direct access to rooms" ON rooms
    FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

CREATE POLICY "Deny direct access to sessions" ON sessions
    FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

CREATE POLICY "Deny direct access to participants" ON participants
    FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

CREATE POLICY "Deny direct access to messages" ON messages
    FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

CREATE POLICY "Deny direct access to attachments" ON attachments
    FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

CREATE POLICY "Deny direct access to reactions" ON reactions
    FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

CREATE POLICY "Deny direct access to invitations" ON invitations
    FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

CREATE POLICY "Deny direct access to call_sessions" ON call_sessions
    FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

CREATE POLICY "Deny direct access to reports" ON reports
    FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

CREATE POLICY "Deny direct access to push_subscriptions" ON push_subscriptions
    FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

-- Storage bucket policy (run in Supabase SQL Editor if creating bucket via SQL)
-- INSERT INTO storage.buckets (id, name, public) VALUES ('quietroom-attachments', 'quietroom-attachments', false)
-- ON CONFLICT (id) DO NOTHING;
