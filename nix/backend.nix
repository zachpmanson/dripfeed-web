{ lib, buildGoModule }:

buildGoModule {
  pname = "dripfeed-backend";
  version = "0.1.0";
  src = lib.cleanSource ../backend;
  vendorHash = "sha256-9kGPz3APEdcn6OV3LbIULGa6pvFIEkMbES/atmVQKIQ=";

  subPackages = [ "." ];
  env.CGO_ENABLED = 0;
  postInstall = ''
    mv "$out/bin/backend" "$out/bin/dripfeed-backend"
  '';

  meta.mainProgram = "dripfeed-backend";
}
