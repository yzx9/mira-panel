{ self, screenWatchFor }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.mira-panel-host;
  inherit (lib) mkEnableOption mkOption types;
  panel = self.packages.${pkgs.stdenv.hostPlatform.system}.mira-panel;
in
{
  options.services.mira-panel-host = {
    enable = mkEnableOption "the mira-panel server in the logged-in macOS GUI session";
    envFile = mkOption {
      type = types.str;
      description = "Absolute path to the private server env file, never its Nix contents.";
    };
    listenAddress = mkOption {
      type = types.str;
      default = "0.0.0.0";
    };
    port = mkOption {
      type = types.port;
      default = 15932;
    };
    localController = mkOption {
      type = types.bool;
      default = true;
    };
    notifications = mkOption {
      type = types.bool;
      default = true;
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = pkgs.stdenv.hostPlatform.isDarwin;
        message = "mira-panel-host requires a macOS GUI session.";
      }
      {
        assertion = lib.hasPrefix "/" cfg.envFile && !lib.hasPrefix "/nix/store/" cfg.envFile;
        message = "mira-panel-host.envFile must name a private file outside the Nix store.";
      }
      {
        assertion = !(cfg.localController && (config.services.mira-panel-companion.enable or false));
        message = "Disable the companion before enabling the local host controller.";
      }
    ];
    launchd.agents.mira-panel-host = {
      enable = true;
      config = {
        ProgramArguments = [ "${panel}/bin/mira-panel" ];
        RunAtLoad = true;
        KeepAlive = true;
        StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/mira-panel-host.log";
        EnvironmentVariables = {
          HOST = cfg.listenAddress;
          PORT = toString cfg.port;
          PANEL_ENV_FILE = cfg.envFile;
          PANEL_LOCAL_CONTROLLER = if cfg.localController then "1" else "0";
          PANEL_NOTIFICATIONS = if cfg.notifications then "1" else "0";
        } // lib.optionalAttrs cfg.localController { PANEL_SCREEN_HELPER = "${screenWatchFor pkgs}"; };
      };
    };
  };
}
