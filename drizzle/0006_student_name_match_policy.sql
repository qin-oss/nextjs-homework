-- 学生免输学号自动关联：按学习通姓名匹配「尚未绑定」的名单行
DROP POLICY IF EXISTS "students_name_match_select" ON "students";
CREATE POLICY "students_name_match_select" ON "students"
  AS PERMISSIVE FOR SELECT TO authenticated
  USING (
    user_id IS NULL
    AND student_name = (
      SELECT p.realname FROM app_profiles p
      WHERE p.user_id = (SELECT auth.uid())
    )
  );

-- === managed grants ===
REVOKE ALL ON TABLE students FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE students TO authenticated;

SELECT relrowsecurity FROM pg_class WHERE relname = 'students';
