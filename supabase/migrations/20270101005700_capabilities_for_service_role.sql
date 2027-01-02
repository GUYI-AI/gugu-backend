-- What a server offers is public, and a server's own tools ask with the service role too: the management console does.
-- Until now that role could ask only where the default privileges of `public` still hand new functions to it; an
-- installation whose defaults are tighter was refused with "permission denied for function capabilities".
GRANT EXECUTE ON FUNCTION public.capabilities() TO service_role;
