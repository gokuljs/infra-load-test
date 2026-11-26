FROM golang:1.26-alpine AS build

WORKDIR /src
COPY go.mod main.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/server .

FROM scratch

ENV HOST=0.0.0.0 PORT=3000
COPY --from=build /out/server /server

USER 65532:65532
EXPOSE 3000
ENTRYPOINT ["/server"]
