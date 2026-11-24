{ self }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.mira-panel-kiosk;
  files = self.packages.${pkgs.stdenv.hostPlatform.system}.mira-panel.kiosk;
  proxyConfig = pkgs.writeText "mira-panel-kiosk.Caddyfile" ''
    {
      admin off
      auto_https off
      persist_config off
    }
    http://127.0.0.1:${toString cfg.port} {
      bind 127.0.0.1
      redir /kiosk /kiosk/ 308
      handle_path /kiosk/* {
        root * ${files}
        header Cache-Control "no-store"
        file_server
      }
      handle {
        reverse_proxy ${cfg.upstream} {
          transport http {
            dial_timeout 3s
            response_header_timeout 40s
          }
        }
      }
    }
  '';
in
{
  options.services.mira-panel-kiosk = {
    enable = lib.mkEnableOption "the kiosk's local clock and panel proxy";
    port = lib.mkOption {
      type = lib.types.port;
      default = 15933;
    };
    upstream = lib.mkOption {
      type = lib.types.strMatching "https?://([[:alnum:].-]+|[[][[:xdigit:]:]+[]])(:[0-9]+)?";
      description = "Origin of the panel host; no path, credentials or trailing slash.";
    };
  };
  config = lib.mkIf cfg.enable {
    # Intentionally not ordered after network-online: the clock must work
    # even when no uplink is available. The kiosk needs no panel secrets.
    systemd.services.mira-panel-kiosk = {
      description = "Local offline clock for mira-panel";
      wantedBy = [ "multi-user.target" ];
      serviceConfig = {
        Type = "notify";
        ExecStart = "${pkgs.caddy}/bin/caddy run --config ${proxyConfig} --adapter caddyfile";
        Restart = "on-failure";
        DynamicUser = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        NoNewPrivileges = true;
        Environment = "XDG_DATA_HOME=%t/mira-panel-kiosk";
        RuntimeDirectory = "mira-panel-kiosk";
      };
    };
  };
}
