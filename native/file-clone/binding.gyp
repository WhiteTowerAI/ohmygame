{
  "targets": [
    {
      "target_name": "file_clone",
      "sources": ["src/file_clone.c"],
      "conditions": [
        ["OS=='win'", { "msvs_settings": { "VCCLCompilerTool": { "WarningLevel": 3 } } }]
      ]
    }
  ]
}
