{ pkgs, ... }:

let
  icat = pkgs.writeShellScriptBin "icat" ''
    exec ${pkgs.kitty.kitten}/bin/kitten icat "$@"
  '';
in

{
  imports = [
    ../apps/cfst.nix
  ];

  home.packages = [
    pkgs.aha
    pkgs.bat
    pkgs.btop
    pkgs.cowsay
    pkgs.coreutils
    pkgs.curl
    pkgs.difftastic
    pkgs.eza
    pkgs.fd
    pkgs.findutils
    pkgs.fortune
    pkgs.fzf
    pkgs.git-cliff
    pkgs.gnugrep
    pkgs.gnused
    pkgs.graphviz
    pkgs.hexyl
    pkgs.htop
    pkgs.hyperfine
    icat
    pkgs.jujutsu
    pkgs.jq
    pkgs.lazygit
    pkgs.lolcat
    pkgs.mcfly
    pkgs.mise
    pkgs.peco
    pkgs.ripgrep
    pkgs.scc
    pkgs.socat
    pkgs.starship
    pkgs.timg
    pkgs.tmux
    pkgs.tokei
    pkgs.tree
    pkgs.vim
    pkgs.wget
    pkgs.yazi
    pkgs.zoxide
  ];
}
