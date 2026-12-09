fn main() {
    println!("cargo:rerun-if-changed=setup.rc");
    println!("cargo:rerun-if-changed=setup.manifest");
    println!("cargo:rerun-if-changed=setup.ico");
    println!("cargo:rerun-if-changed=ui");
    static_vcruntime::metabuild();
    embed_resource::compile("setup.rc", embed_resource::NONE).manifest_required().unwrap();
}
