// Links the Visual C++ runtime into omg.exe (the C runtime stays Windows' own), so it runs on a Windows without the
// Visual C++ Redistributable, as a fresh one is.
fn main() {
    static_vcruntime::metabuild();
}
