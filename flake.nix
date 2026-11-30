{
  description = "Heading Attachments, an Obsidian plugin";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      forAllSystems =
        f:
        nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ] (
          system: f nixpkgs.legacyPackages.${system}
        );
    in
    {
      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [ pkgs.nodejs ];

          # Without this, an npm cache path built from the variable can resolve literally
          # and create a folder named ${XDG_CACHE_HOME} inside the repo.
          shellHook = ''
            export XDG_CACHE_HOME="''${XDG_CACHE_HOME:-$HOME/.cache}"
          '';
        };
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt);
    };
}
