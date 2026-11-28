# YOLO model

Model awal dimuat dari Hugging Face saat kamera dibuka. Jika ingin offline atau
menggunakan model merek toko sendiri, letakkan model ONNX hasil export Ultralytics
dengan nama `yolo11n.onnx` di folder ini lalu ubah URL model di `app.js`.

Aplikasi akan memuat file tersebut secara lokal saat modal kamera dibuka. Model bawaan
YOLO hanya mengenali kelas umum; untuk mengenali merek produk toko, gunakan model yang
telah dilatih dengan dataset produk toko.
