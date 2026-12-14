{ lib, buildGoModule }:

buildGoModule {
  pname = "dripfeed-backend";
  version = "0.1.0";
  src = lib.cleanSource ../backend;
  vendorHash = "sha256-d40eNE1EzegaasdRx9ZXIekr4Mm3QcErxhDnQhQ8cpo=";

  subPackages = [ "." ];
  env.CGO_ENABLED = 0;
  postInstall = ''
    mv "$out/bin/backend" "$out/bin/dripfeed-backend"
  '';

  meta.mainProgram = "dripfeed-backend";
}
