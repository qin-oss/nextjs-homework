CREATE POLICY "students_declared_no_select" ON "students" AS PERMISSIVE FOR SELECT TO "authenticated" USING ("students"."user_id" IS NULL
        AND "students"."student_no" = (
          SELECT p.student_no FROM app_profiles p
          WHERE p.user_id = (SELECT auth.uid())
        ));

-- === managed grants ===
REVOKE ALL ON TABLE students FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE students TO authenticated;