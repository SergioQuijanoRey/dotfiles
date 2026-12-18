{
  config,
  pkgs,
  stablepkgs,
  ...
}: let
  # WSL has no ALSA card; WSLg only exposes a PulseAudio server. Route ALSA's
  # default devices to PulseAudio so cpal (pi voice capture) finds a microphone.
  piAsoundrc = pkgs.writeText "pi-asoundrc" ''
    pcm_type.pulse {
      lib "${pkgs.alsa-plugins}/lib/alsa-lib/libasound_module_pcm_pulse.so"
    }
    ctl_type.pulse {
      lib "${pkgs.alsa-plugins}/lib/alsa-lib/libasound_module_ctl_pulse.so"
    }
    pcm.!default {
      type pulse
      hint.description "Default Audio Device (via WSLg PulseAudio)"
    }
    ctl.!default {
      type pulse
    }
  '';
in {
  # Home manager needed info
  home.username = "sergio";
  home.homeDirectory = "/home/sergio";
  home.stateVersion = "24.11";
  programs.home-manager.enable = true;

  home.packages =
    # Shell experience packages
    [
      pkgs.zellij
      pkgs.zoxide
      pkgs.ranger
      pkgs.yazi
      pkgs.direnv
      pkgs.atuin
      pkgs.starship
      pkgs.ripgrep
      pkgs.fd
      pkgs.zip
      pkgs.unzip
      pkgs.xdg-utils
      pkgs.wsl-open
    ]
    ++
    # Dev packages
    [
      pkgs.just
      pkgs.neovim
      pkgs.trash-cli
      pkgs.bat
      pkgs.lazygit
      pkgs.git-graph
      pkgs.difftastic
      pkgs.podman
      pkgs.marksman
      pkgs.delta
      pkgs.cargo
      pkgs.duckdb
      pkgs.uv
      pkgs.devenv
      # Dependencies for neovim plugins
      pkgs.lua54Packages.luarocks # Nvim dap relies on this
      pkgs.typst
    ]
    ++
    # System packages
    [
      pkgs.bottom
      pkgs.sqlite
      pkgs.mate.engrampa
      pkgs.duf
      pkgs.dust
      pkgs.gcc
      pkgs.speedtest-cli
      pkgs.eza
      pkgs.kanata
      pkgs.alsa-lib
    ]
    ++
    # Desktop packages
    [
      pkgs.zathura
      pkgs.obsidian
      pkgs.dbeaver-bin
      pkgs.keepassxc
    ]
    ++
    # Document writing
    [
      pkgs.pandoc
    ]
    ++
    # Lib packages
    [
      pkgs.glibc
      pkgs.libcxx
    ]
    ++
    # Language LSPs
    [
      pkgs.nixd
      pkgs.mypy
      pkgs.lua-language-server
      pkgs.tinymist
    ]
    ++
    # Code formatters
    [
      pkgs.alejandra
      pkgs.sleek
      pkgs.stylua
      pkgs.ruff
    ]
    ++
    # AI Tools
    [
      pkgs.claude-code
      # pi runs on Nix's node/glibc loader, which never searches Ubuntu's
      # /usr/lib, so the voice-mode addon (@handy-computer/recorder) cannot dlopen
      # libasound.so.2 even though Ubuntu has it. We prefix LD_LIBRARY_PATH for pi.
      # WSL also has no ALSA card and WSLg only provides PulseAudio, so ALSA
      # `default` is routed to the pulse plugin. Both are done only for pi so other
      # programs (including Ubuntu's libasound, which cannot load Nix-built
      # plugins) are unaffected.
      (pkgs.symlinkJoin {
        name = "pi-coding-agent-with-alsa";
        paths = [pkgs.pi-coding-agent];
        nativeBuildInputs = [pkgs.makeWrapper];
        postBuild = ''
          rm $out/bin/pi
          makeWrapper ${pkgs.pi-coding-agent}/bin/pi $out/bin/pi \
            --prefix LD_LIBRARY_PATH : ${pkgs.lib.makeLibraryPath [pkgs.alsa-lib]} \
            --set ALSA_CONFIG_PATH "${pkgs.alsa-lib}/share/alsa/alsa.conf:${piAsoundrc}" \
            --set-default PULSE_SERVER unix:/mnt/wslg/PulseServer
        '';
      })
      # I need this package to have npm access to install pi extensions
      pkgs.nodejs_26
    ];
}
