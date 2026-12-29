FROM alpine:3.22 AS fetch
ARG PB_VERSION
ARG PB_SHA256
ADD https://ganigeorgiev.com/meta/pocketbase/pocketbase/download/v${PB_VERSION}/pocketbase_${PB_VERSION}_linux_amd64.zip /tmp/pb.zip
RUN echo "${PB_SHA256}  /tmp/pb.zip" | sha256sum -c - && unzip -q /tmp/pb.zip pocketbase -d /out

FROM alpine:3.22
RUN apk add --no-cache ca-certificates && adduser -D -H -u 10001 pb && mkdir -p /pb/data && chown pb /pb/data
COPY --from=fetch /out/pocketbase /pb/pocketbase
COPY bootstrap /pb/bootstrap
# Not COPY --chmod: the panel builds with the classic builder, and checkouts may be owner-only.
RUN chmod -R 755 /pb/pocketbase /pb/bootstrap
USER 10001
WORKDIR /pb
EXPOSE 8090
CMD ["/pb/pocketbase","serve","--http=0.0.0.0:8090","--dir=/pb/data/pb_data","--hooksDir=/pb/data/pb_hooks","--migrationsDir=/pb/data/pb_migrations","--publicDir=/pb/data/pb_public"]
