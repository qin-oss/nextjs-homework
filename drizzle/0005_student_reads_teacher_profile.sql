-- 学生可读取自己绑定教师的档案（展示老师姓名、支持切换老师），其余数据仍按最小授权隔离
DROP POLICY IF EXISTS "app_profiles_teacher_of_student_select" ON "app_profiles";
CREATE POLICY "app_profiles_teacher_of_student_select" ON "app_profiles"
  AS PERMISSIVE FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM students s
      WHERE s.user_id = (SELECT auth.uid())
        AND s.teacher_id = app_profiles.user_id
    )
  );

-- === managed grants ===
REVOKE ALL ON TABLE app_profiles FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE app_profiles TO authenticated;

SELECT relrowsecurity FROM pg_class WHERE relname = 'app_profiles';
