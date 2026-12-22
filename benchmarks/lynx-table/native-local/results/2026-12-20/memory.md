
## android-mem-large

| arm | round | baseline | after create 5k | clear +5s | clear +30s | clear +60s | cycle 1 | cycle 10 | settled |
|---|---|---|---|---|---|---|---|---|---|
| ord | 0 | 69 (native 24) | 414 (native 280) | 380 (native 254) | 377 (native 254) | 377 (native 254) | 375 (native 222) | 254 (native 145) | 196 (native 110) |
| rc (page never loaded, invalid) | 0 | 63 (native 26) | 63 (native 24) | 63 (native 24) | 63 (native 24) | 63 (native 24) | 63 (native 24) | 63 (native 24) | 63 (native 24) |
| et | 0 | 70 (native 24) | 429 (native 297) | 403 (native 275) | 400 (native 275) | 400 (native 275) | 425 (native 273) | 425 (native 279) | 413 (native 278) |
| react | 0 | 66 (native 24) | 507 (native 319) | 363 (native 176) | 227 (native 81) | 222 (native 81) | 262 (native 92) | 223 (native 86) | 192 (native 66) |
| vapor | 0 | 71 (native 24) | 610 (native 333) | 560 (native 300) | 557 (native 300) | 557 (native 300) | 642 (native 341) | 517 (native 147) | 470 (native 121) |
| upnew | 0 | 80 (native 25) | 553 (native 339) | 531 (native 314) | 528 (native 314) | 528 (native 314) | 388 (native 225) | 267 (native 135) | 245 (native 121) |
| upnew | 1 | 80 (native 25) | 565 (native 339) | 533 (native 315) | 530 (native 315) | 530 (native 315) | 387 (native 225) | 290 (native 157) | 227 (native 124) |
| vapor | 1 | 71 (native 24) | 611 (native 333) | 560 (native 300) | 557 (native 300) | 557 (native 300) | 643 (native 341) | 508 (native 146) | 472 (native 124) |
| react | 1 | 66 (native 24) | 503 (native 315) | 360 (native 173) | 223 (native 78) | 219 (native 78) | 259 (native 88) | 223 (native 86) | 192 (native 65) |
| et | 1 | 69 (native 24) | 435 (native 298) | 404 (native 275) | 400 (native 275) | 400 (native 275) | 426 (native 274) | 427 (native 281) | 415 (native 280) |
| rc (page never loaded, invalid) | 1 | 63 (native 26) | 63 (native 24) | 63 (native 24) | 63 (native 24) | 63 (native 24) | 63 (native 24) | 63 (native 24) | 63 (native 24) |
| ord | 1 | 70 (native 24) | 411 (native 281) | 383 (native 256) | 380 (native 256) | 379 (native 256) | 370 (native 217) | 234 (native 129) | 197 (native 110) |

## ios-mem-large

| arm | round | baseline | after create 5k | clear +5s | clear +30s | clear +60s | cycle 1 | cycle 10 | settled |
|---|---|---|---|---|---|---|---|---|---|
| ord | 0 | 68 (CA 1 MB/19) | 1303 (CA 931 MB/15019) | 458 (CA 86 MB/15019) | 448 (CA 86 MB/15019) | 448 (CA 86 MB/15019) | 341 (CA 187 MB/3019) | 258 (CA 157 MB/3019) | 124 (CA 23 MB/3019) |
| rc | 0 | 64 (CA 1 MB/19) | 1278 (CA 931 MB/15019) | 177 (CA 1 MB/19) | 204 (CA 1 MB/19) | 197 (CA 1 MB/19) | 123 (CA 1 MB/19) | 106 (CA 1 MB/19) | 106 (CA 1 MB/19) |
| et | 0 | 68 (CA 1 MB/19) | 1315 (CA 931 MB/15019) | 472 (CA 86 MB/15019) | 472 (CA 86 MB/15019) | 461 (CA 86 MB/15019) | 490 (CA 113 MB/15019) | 585 (CA 214 MB/15019) | 464 (CA 92 MB/15019) |
| react | 0 | 66 (CA 1 MB/19) | 1361 (CA 930 MB/15019) | 181 (CA 1 MB/19) | 196 (CA 1 MB/19) | 189 (CA 1 MB/19) | 371 (CA 167 MB/3019) | 321 (CA 169 MB/6019) | 190 (CA 39 MB/6019) |
| vapor | 0 | 67 (CA 1 MB/19) | 1372 (CA 930 MB/15019) | 528 (CA 86 MB/15019) | 490 (CA 86 MB/15019) | 501 (CA 86 MB/15019) | 732 (CA 260 MB/18019) | 300 (CA 179 MB/6019) | 160 (CA 39 MB/6019) |
| upnew | 0 | 75 (CA 1 MB/19) | 1392 (CA 931 MB/15019) | 519 (CA 86 MB/15019) | 528 (CA 86 MB/15019) | 530 (CA 86 MB/15019) | 331 (CA 169 MB/3019) | 272 (CA 156 MB/3019) | 133 (CA 16 MB/3019) |
| upnew | 1 | 75 (CA 1 MB/19) | 1385 (CA 931 MB/15019) | 542 (CA 86 MB/15019) | 562 (CA 86 MB/15019) | 562 (CA 86 MB/15019) | 340 (CA 169 MB/3019) | 325 (CA 187 MB/3019) | 175 (CA 23 MB/3019) |
| vapor | 1 | 67 (CA 1 MB/19) | 1382 (CA 931 MB/15019) | 539 (CA 86 MB/15019) | 542 (CA 86 MB/15019) | 542 (CA 86 MB/15019) | 741 (CA 261 MB/18019) | 282 (CA 168 MB/3019) | 137 (CA 23 MB/3019) |
| react | 1 | 66 (CA 1 MB/19) | 1357 (CA 930 MB/15019) | 178 (CA 1 MB/19) | 175 (CA 1 MB/19) | 189 (CA 1 MB/19) | 272 (CA 66 MB/3019) | 373 (CA 178 MB/6019) | 250 (CA 39 MB/6019) |
| et | 1 | 69 (CA 1 MB/19) | 1325 (CA 932 MB/15019) | 479 (CA 86 MB/15019) | 479 (CA 86 MB/15019) | 479 (CA 86 MB/15019) | 654 (CA 257 MB/15019) | 609 (CA 224 MB/15019) | 481 (CA 92 MB/15019) |
| rc | 1 | 65 (CA 1 MB/19) | 1276 (CA 931 MB/15019) | 179 (CA 1 MB/19) | 162 (CA 1 MB/19) | 162 (CA 1 MB/19) | 104 (CA 1 MB/19) | 91 (CA 1 MB/19) | 91 (CA 1 MB/19) |
| ord | 1 | 68 (CA 1 MB/19) | 1294 (CA 931 MB/15019) | 449 (CA 86 MB/15019) | 477 (CA 86 MB/15019) | 477 (CA 86 MB/15019) | 581 (CA 272 MB/18019) | 311 (CA 187 MB/3019) | 147 (CA 23 MB/3019) |

## android-mem-cycles

| arm | round | baseline | cycle 1 | cycle 5 | cycle 10 | cycle 15 | cycle 20 | settled |
|---|---|---|---|---|---|---|---|---|
| ord | 0 | 70 | 138 | 188 | 188 | 191 | 208 | 182 |
| et | 0 | 70 | 144 | 169 | 172 | 183 | 180 | 168 |
| react | 0 | 66 | 155 | 213 | 177 | 186 | 188 | 153 |
| vapor | 0 | 71 | 173 | 228 | 225 | 209 | 229 | 201 |
| upnew | 0 | 80 | 170 | 228 | 233 | 231 | 232 | 206 |
| upnew | 1 | 80 | 173 | 221 | 226 | 233 | 235 | 208 |
| vapor | 1 | 71 | 173 | 227 | 203 | 210 | 201 | 194 |
| react | 1 | 67 | 155 | 214 | 188 | 184 | 199 | 165 |
| et | 1 | 70 | 146 | 169 | 174 | 176 | 191 | 178 |
| ord | 1 | 69 | 137 | 191 | 185 | 190 | 201 | 175 |
| ord | 2 | 70 | 141 | 188 | 192 | 194 | 211 | 185 |
| et | 2 | 70 | 147 | 171 | 172 | 184 | 178 | 166 |
| react | 2 | 66 | 158 | 179 | 180 | 179 | 198 | 163 |
| vapor | 2 | 71 | 174 | 229 | 220 | 168 | 189 | 162 |
| upnew | 2 | 80 | 173 | 224 | 225 | 259 | 246 | 219 |
