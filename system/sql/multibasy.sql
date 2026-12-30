-- The panel's own role and schema. Not a superuser, and no API role may use the schema.
\set panelpass `echo "$MULTIBASY_DB_PASSWORD"`

CREATE ROLE multibasy LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'panelpass';
CREATE SCHEMA multibasy AUTHORIZATION multibasy;
ALTER ROLE multibasy SET search_path = multibasy;
REVOKE ALL ON SCHEMA multibasy FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE multibasy REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE multibasy REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE multibasy REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated, service_role;
