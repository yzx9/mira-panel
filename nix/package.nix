{ pkgs, src }:
# Preserve the workspace layout: the server runs TypeScript directly and loads
# both Vite outputs relative to its own source, not the current directory.
pkgs.buildNpmPackage {
  pname = "mira-panel";
  version = "0.0.0";
  inherit src;
  nodejs = pkgs.nodejs_24;
  npmDeps = pkgs.importNpmLock { npmRoot = src; };
  npmConfigHook = pkgs.importNpmLock.npmConfigHook;
  outputs = [
    "out"
    "kiosk"
  ];
  nativeBuildInputs = [ pkgs.makeWrapper ];
  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib/mira-panel/packages $out/bin $kiosk
    cp -r packages/{server,web,shared,companion} $out/lib/mira-panel/packages/
    cp -r node_modules package.json $out/lib/mira-panel/
    # Do not leave workspace links pointing at the temporary build tree or
    # at a source-only copy without its sibling dependencies.
    rm -rf $out/lib/mira-panel/node_modules/@mira-panel
    mkdir -p $out/lib/mira-panel/node_modules/@mira-panel
    for workspace in server web shared companion; do
      ln -s ../../packages/$workspace $out/lib/mira-panel/node_modules/@mira-panel/$workspace
    done
    makeWrapper ${pkgs.lib.getExe pkgs.nodejs_24} $out/bin/mira-panel \
      --add-flags $out/lib/mira-panel/packages/server/src/index.ts
    cp -r packages/kiosk/dist/. $kiosk/
    runHook postInstall
  '';
}
