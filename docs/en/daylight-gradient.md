# How to Use the Daylight Gradient

You can show a gradient at the bottom of each post that changes color with the movement of the sun. The color depends on how high the sun was when the post was written.

---

## How to Set It Up

Turn **"Daylight gradient"** on or off in the "Advanced" section of the settings. It's off by default.

When you turn it on, it's also shown on your existing posts.

---

## How the Colors Change

- **Morning**: pale purple or pink to orange
- **Daytime**: gold
- **Evening**: orange or pink to pale purple
- **Night**: blue to indigo

Sunrise and sunset change with the seasons, so a post written at 6 PM has a different color in summer than in winter.

The colors are adjusted automatically to suit the post's background and text colors.

### Where It's Shown

- Posts in the timeline
- Posts saved in your daily notes (Live Preview and Reading view)

It isn't shown on these posts:

- Posts whose background color is changed by a tag rule
- Posts pinned to the top of the timeline (it's still shown on them in your daily notes)

---

## Set the Latitude and Longitude

When "Daylight gradient" is on, the **"Latitude and longitude"** field appears. Use it to set the place used to work out sunrise and sunset.

If the field is blank, Wrot uses the city your device's time zone is named after. For example, everywhere on US Pacific Time uses Los Angeles. In winter, the sun rises about an hour later in Seattle than in Los Angeles, so if you're far from that city, entering your latitude and longitude brings the times closer to your actual sunrise and sunset.

1. Look up the latitude and longitude in a map app or on a map site, and copy them.
2. Paste them into the "Latitude and longitude" field.
3. Press `Enter`, or click or tap outside the field. The value is rounded to one decimal place, like `47.6/-122.3`.
4. Check that the place is right by looking at today's sunrise and sunset times, shown below the description.

### Finding Them in Google Maps

- **Computer**: Right-click the place on the map, then click the numbers at the top of the menu to copy the latitude and longitude.
- **Phone or tablet**: Touch and hold an unlabeled spot on the map to drop a pin. The latitude and longitude are shown in the search box on Android, and in the place details on iPhone and iPad.

### Accepted Formats

Enter the latitude first, then the longitude. Either of these formats works:

- `47.6062, -122.3321`
- `47°36′22″N 122°19′56″W`

If you don't use the letters N, S, E, and W, put `-` before south latitudes and west longitudes, as in `-33.9, 151.2`.

---

## Your Location

- Wrot never gets your device's location. Sunrise and sunset are worked out on your device, without any network requests.
- The latitude and longitude you enter are rounded to one decimal place and saved in Wrot's settings file (`data.json`) in your vault. If you sync or share your vault, this file may be included.

---

## Troubleshooting

### The gradient isn't shown

- Check that "Daylight gradient" is on in the settings.
- Check that a tag rule isn't changing the post's background color.
- Check that the daily note isn't open in Source mode.

### "Couldn't read this as a latitude and longitude." appears

- Check that you've entered both the latitude and the longitude.
- Place names and addresses can't be read. Enter numbers instead.

### "The sun doesn't both rise and set here today." appears

This appears for places near the North or South Pole on days when the sun stays up or stays down all day. The gradient is still shown, in colors that match the height of the sun.
