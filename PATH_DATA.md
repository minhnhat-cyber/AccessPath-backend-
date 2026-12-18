# Dữ liệu đường đi bộ AccessPath

Chạy từ thư mục backend với Node 26. Mỗi lệnh mặc định chỉ kiểm tra, trừ khi có `--save` hoặc `--mongo`. Không dùng dữ liệu mô phỏng làm dữ liệu khảo sát.

## Khảo sát tại AU

Sao chép `data/survey-template.csv` thành `survey.csv` và lưu UTF-8. Mỗi dòng là một vị trí quan sát, có mã segmentId riêng, lat và lon WGS84 dạng thập phân. Không lưu danh tính hoặc hành trình người khảo sát. Dùng highway là footway, path, pedestrian, steps hoặc crossing. Nếu bỏ trống highway với segmentId của survey, chương trình hiểu là footway. Mỗi vị trí khác nhau cần mã riêng.

- widthM, kerbHeightM và restAreaDistanceM tính bằng mét. slopePercent là phần trăm có dấu theo hướng khảo sát. steps là số bậc. Chiều dài chỉ được ước tính từ LineString, không từ điểm.
- ramp, wheelchairRamp, lighting, covered, tactilePaving và audibleSignal nhận 1 hoặc 0. Để trống nếu chưa biết. kerb nhận raised, lowered hoặc flush. smoothness dùng phân loại OSM, ví dụ bad. floodRisk nhận 1, 2, 3 tương ứng thấp, vừa, cao theo lịch sử. Không gán mức ngập của cả khu cho một điểm.
- Kiểm tra accepted và rejected trước khi lưu. Chương trình giữ dòng hợp lệ đầu tiên theo mã trong cùng nguồn, bỏ tọa độ ngoài khung ±0,01 độ của campus. Khung này có cả đường lân cận. Không tự kết luận một điểm nằm trong trường.

```powershell
node scripts/import-paths.mjs suvarnabhumi survey survey.csv
node scripts/import-paths.mjs suvarnabhumi survey survey.csv --save
```

## Nguồn khác

```powershell
node scripts/import-paths.mjs huamak osm --save
node scripts/import-paths.mjs suvarnabhumi osm access.geojson paths.geojson --save
node scripts/import-paths.mjs huamak crosswalk crossings.csv
node scripts/import-paths.mjs huamak flood flood.geojson
node scripts/import-paths.mjs chiangmai inclusive_mobility.csv
```

- Không truyền file cho osm để lấy hai lớp Overpass trực tiếp. Mỗi lớp giới hạn 300 đối tượng. Khi tái sử dụng, ghi nguồn [© OpenStreetMap contributors, ODbL](https://www.openstreetmap.org/copyright).
- Các nhãn nguồn survey, au, crosswalk, flood, goodwalk, riskpoint và osm dùng chung định dạng CSV, mảng JSON hoặc GeoJSON FeatureCollection. Cột id hoặc segmentId bắt buộc. GeoJSON dùng Point hoặc LineString với thứ tự kinh độ, vĩ độ. Dữ liệu gốc XLSX, PDF, tên cột tiếng Thái hoặc hệ tọa độ khác cần chuyển về mẫu trước. Nguồn crosswalk tự gắn highway=crossing. Chỉ chuyển dữ liệu được phép sử dụng. Không giả định có dữ liệu quanh AU.
- Với Chiang Mai, chỉ tính trung vị speed_kmh theo mode walk và wheelchair, gồm cả lúc dừng. Không lưu GPS hay tự áp tốc độ sang AU.
- Nguồn tham khảo gồm [Bangkok Crosswalk](https://data.go.th/dataset/crosswalk_50), [Flood Risk](https://data.go.th/dataset/flood_risk), [GoodWalk](https://urbandata.theurbanis.com/opendata/gw), [Inclusive Mobility in Chiang Mai](https://data.mendeley.com/datasets/yfkgwtrmh4/1).

## Lưu và hiển thị

`--save` thay toàn bộ bản dữ liệu cùng campus và nguồn trong .path-data. Truyền cùng lúc tất cả file của nguồn đó. Không ghi đè khi không có dòng hợp lệ. Mỗi bản tối đa 2.000 đối tượng và 8 MB. Với MongoDB, cấu hình MONGODB_URI và MONGODB_DB trong môi trường, dùng --mongo để ghi collection pathSnapshots và đặt PATH_DATA_STORE=mongo cho backend để đọc. Không lưu thông tin kết nối vào Git.

Bản đồ tự gọi /api/osm?campus=huamak&layer=local hoặc campus suvarnabhumi. Bộ nhớ đệm backend 60 giây, tối đa 2.000 điểm và đoạn tổng cộng cho mỗi campus. Mở lại tuyến sau khi cập nhật. Ghép gần tuyến chỉ là gợi ý, không chứng minh đúng lối đi. Không có dữ liệu không có nghĩa là đi qua được.

trialPoints lấy mức lớn nhất theo hồ sơ trong các điều kiện có đủ dữ liệu của một đối tượng. Bậc thang thiếu dốc cho xe lăn dùng possibleWheelchairBlock riêng, không cho điểm 0. Điểm thử nghiệm chưa hiệu chuẩn, không thay đổi Trust Points hoặc thứ tự tuyến. Không suy diễn tối trời, đang mưa hay thiếu ghế nghỉ từ các cột rỗng.
