# The official PostgREST image has no shell. Its one binary (static) on a small image that has one, so
# that this service starts like every other: through /secrets/run.sh, which drops the host's settings.
FROM postgrest/postgrest:v14.18 AS postgrest

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
COPY --from=postgrest /bin/postgrest /bin/postgrest
USER 1000
