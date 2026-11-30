# Mandelbrot set

It seems simple rules can and often will generate incredibly complex systems. This is famously demonstrated via fractals. A simple function that if mapped out generates a shape with incredible complexity. An object with finite area, yet a boundary that’s infinitely long. Of these the Mandelbrot set is perhaps the most famous.

This set was first defined and drawn by Robert W. Brooks and Peter Matelski in 1978. It has later gained widespread recognition and awe because of its mathematical richness and incredible beauty.

This page renders this fractal on your machine. With this page you may look at both the Julia sets making up the Mandelbrot and the set itself at any depth. The Mandelbrot is computed on the CPU in WASM, split across all your cores with web workers, while the Julia sets are drawn on the GPU with WebGL. There is no limit to how far you can zoom: positions are stored as arbitrarily long stacked integers, so the only limit is your patience.

The Mandelbrot itself is computed with this simple looking formula:

$$
z_{n+1} = z_n^2 + c
$$

We define \(c\) as a complex number. Let’s choose \(c = -0.5125 + 0.5213i\) as this is the value of our Julia-set the moment we load the page. We always start with \(z_0 = 0\). The formula then gives us:

$$
z_{1} = 0^2 - 0.5125 + 0.5213i
$$
$$
z_{2} = (-0.5125 + 0.5213i)^2 - 0.5125 + 0.5213i
$$
$$
z_{3} = (-0.5216 - 0.0128i)^2 - 0.5125 + 0.5213i
$$
$$
\text{and so on...}
$$

If we map all values of \(z\) onto the complex plane, we see a shape. This shape is our Julia set. For this particular value of \(c\) it looks like the small image in the Julia-set viewer when you first load the page. This shape is itself fascinating and beautiful, and represents a traversal of the plane.

We may now move the Julia-set cursor around. The shape will morph and change depending on the starting position. If we are to move the Julia-cursor well within the Mandelbrot set, the Julia-set becomes simple and solid. If we move it outside the Mandelbrot the Julia-set becomes sparse and disconnected. This is how the Mandelbrot itself is calculated.

For any value \(c\) that produces a disconnected Julia-set we color it black in the complex plane. For any value of \(c\) that produces a Julia-set which is completely connected, we color it blue in the complex plane. If we do this for every pixel on our screen, we get the all-too-famous Mandelbrot set, where the inside of set is bule and outside is black.

In this render I have taken some common artistic liberties. Firstly we color according to how quickly \(z\) escapes, and how close the point is to the set, not just either-or. Also I have chosen to remove the solid infill and only color the border between the set and its surroundings. You may turn the infill back on, change the color and switch between a glow and a banded style in the settings.

A more mathematical way to figure out if the Julia-sets are connected is to look at their limit. If \(z\) goes to infinity then the set is disconnected. It is proven that if \(z\) ever escapes a radius of 2 it will always diverge to infinity. Therefore we may test \(n\) iterations until \(z\) falls outside \(r = 2\). If \(z\) still has not escaped after \(n\) iterations we assume the point is inside the set. The deeper you zoom, the larger \(n\) has to be to tell the inside from the outside, so the page picks \(n\) for you: it keeps raising it until the picture stops changing. Points that are provably inside, because their orbit settles into a stable cycle, are detected directly, so the solid parts of the set do not waste iterations. You can still turn off auto and set \(n\) yourself.

Going deep needs a few tricks. Ordinary floating point numbers run out of precision at a zoom of about \(10^{15}\). Beyond that the page computes a single reference orbit at full precision with long integers, and every other pixel is computed as a tiny difference from that orbit using ordinary fast numbers (perturbation). Past \(10^{300}\) even the differences are too small for normal floating point, so they carry their own exponent. Finally, large stretches of iterations are skipped at once by approximating them with a linear step, which makes deep zooms many times faster.

Mandelbrot itself is mathematically rich. Looking at subsections of the set produces recognizable and useful mathematical phenomena. Looking at the real number line within the set and how many iterations it takes to prove continuity of Julia-sets gives us the bifurcation diagram of the logistic map. Also complexity of fractals makes them useful in some cryptographic processes. We may also analyze the fractal in other ways. For example we may choose to color based on number of visits \(z\) has to the same place rather than escape iterations. We then get the Buddhabrot, antother beutiull shape.

One may start to question. Did we invent the Mandelbrot set by analyzing a function in a specific way, or did we discover the shape as an emergent phenomenon of the function itself? Perhaps the function is itself a way of analyzing the complex plane. If so, what is not emergent?
