Pod::Spec.new do |s|
  s.name           = 'CodecastClientCert'
  s.version        = '1.0.0'
  s.summary        = 'Presents a client certificate to one self-hosted server'
  s.description    = 'Imports a .p12 into the app keychain and answers the client certificate request of fetch, image loads and the live socket for one origin only.'
  s.author         = 'Codecast'
  s.homepage       = 'https://codecast.sh'
  s.license        = 'MIT'
  s.platforms      = { :ios => '16.0' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = "**/*.{h,m,mm,swift,hpp,cpp}"
end
