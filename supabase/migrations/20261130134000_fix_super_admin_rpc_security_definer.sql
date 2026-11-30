-- Allow authenticated users to call the public Super Admin check safely.
-- The implementation reads the private allowlist, whose schema is intentionally
-- not exposed to API roles. SECURITY DEFINER lets this narrow boolean wrapper
-- invoke the private SECURITY DEFINER function without exposing the private schema.
alter function public.is_current_user_super_admin() security definer;
alter function public.is_current_user_super_admin() set search_path = '';
grant execute on function public.is_current_user_super_admin() to authenticated;
