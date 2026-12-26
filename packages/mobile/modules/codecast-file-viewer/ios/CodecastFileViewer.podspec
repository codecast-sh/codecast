Pod::Spec.new do |s|
  s.name           = 'CodecastFileViewer'
  s.version        = '1.0.0'
  s.summary        = 'Opens a file an agent sent in the system document viewer'
  s.description    = 'Downloads one file in a session of its own and shows it in Quick Look, on the device, with no hosted viewer.'
  s.author         = 'Codecast'
  s.homepage       = 'https://codecast.sh'
  s.license        = 'MIT'
  s.platforms      = { :ios => '16.0' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.dependency 'CodecastClientCert'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = "**/*.{h,m,mm,swift,hpp,cpp}"
end
